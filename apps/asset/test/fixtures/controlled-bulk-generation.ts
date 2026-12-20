import { randomUUID } from 'node:crypto';
import { Effect } from 'effect';
import {
  BulkGenerationFailure,
  type BulkGenerationStorePort,
  type FailedFile,
  type FileFailure,
  type Plan,
  type PlanningWork,
  type PlanScope,
  type PopulationAsset,
  type Run,
  type RunWork,
  type TargetSummary,
} from '../../src/capabilities/bulk-generation/index.js';

interface StoredPlan {
  plan: Plan;
  cursor: number;
  leaseId: string | null;
  availableAt: number;
}
interface StoredRun {
  run: Run;
  leaseId: string | null;
  availableAt: number;
  exhausted: boolean;
}
interface RunFile {
  readonly runId: string;
  readonly assetId: string;
  readonly generation: number;
  readonly dispatchedAt: Date;
  status: 'running' | 'completed' | 'failed';
  failedAt?: Date;
  failure?: FileFailure;
  notified: boolean;
  readonly notificationId: string;
}
/** The per-Asset generation responsibility a run schedules. */
interface Job {
  generation: number;
  status: 'pending' | 'completed' | 'quarantined';
  failure?: FileFailure;
}
interface OwnedAsset {
  readonly assetId: string;
  readonly applicationId: string;
  readonly assetType: string;
  readonly position: number;
  deleted: boolean;
  outcomes: PopulationAsset['outcomes'];
}
const keyOf = (summary: { assetType: string; target: string }) =>
  `${summary.assetType}\u0000${summary.target}`;
const unfinished = (run: Run) =>
  run.state !== 'completed' && run.state !== 'completed-with-failures';
const finishedStates = (failed: number) =>
  failed > 0 ? ('completed-with-failures' as const) : ('completed' as const);
const compare = (a: TargetSummary, b: TargetSummary) =>
  a.assetType === b.assetType ? (a.target < b.target ? -1 : 1) : a.assetType < b.assetType ? -1 : 1;

/** In-memory plans with the production adapter's idempotency, high-water mark, lease and
 * cursor rules. `addAsset`, `deleteAsset` and `activate` stand in for other capabilities. */
export function controlledBulkGenerationStore(
  options: { readonly leaseMs?: number; readonly now?: () => number } = {}
) {
  const leaseMs = options.leaseMs ?? 30000;
  const now = options.now ?? Date.now;
  let active: string | null = null;
  let activeTargets: Readonly<Record<string, readonly string[]>> = {};
  let position = 0;
  const assets: OwnedAsset[] = [];
  const plans = new Map<string, StoredPlan>();
  const requests = new Map<string, { request: string; planId: string }>();
  const summaries = new Map<string, Map<string, TargetSummary>>();
  const runs = new Map<string, StoredRun>();
  const files: RunFile[] = [];
  const jobs = new Map<string, Job>();
  const claimLost = (operation = 'record') =>
    Effect.fail(new BulkGenerationFailure({ operation, cause: 'claim-lost' }));
  const covers = (scope: PlanScope, asset: OwnedAsset) =>
    scope.kind === 'asset-types'
      ? scope.assetTypes.includes(asset.assetType)
      : scope.assetIds.includes(asset.assetId);
  const listed = (scope: PlanScope) =>
    scope.kind === 'asset-types'
      ? assets.filter((asset) => !asset.deleted && covers(scope, asset))
      : scope.assetIds.flatMap((assetId) => {
          const asset = assets.find((item) => item.assetId === assetId && !item.deleted);
          return asset ? [asset] : [];
        });
  /** Scopes overlap when an existing Asset belongs to both; equal named Asset IDs always do. */
  const overlaps = (a: PlanScope, b: PlanScope) => {
    if (a.kind === 'asset-types' && b.kind === 'asset-types')
      return a.assetTypes.some((type) => b.assetTypes.includes(type));
    if (a.kind === 'asset-ids' && b.kind === 'asset-ids')
      return a.assetIds.some((id) => b.assetIds.includes(id));
    return listed(a).some((asset) => covers(b, asset));
  };
  const runWorkOf = (stored: StoredRun, leaseId: string): RunWork => ({
    runId: stored.run.runId,
    leaseId,
    revision: stored.run.revision,
    scope: stored.run.scope,
    highWaterMark: stored.run.highWaterMark,
    cursor: stored.run.cursor,
    running: files.filter((file) => file.runId === stored.run.runId && file.status === 'running')
      .length,
    exhausted: stored.exhausted,
  });
  const leasedRun = (work: RunWork) => {
    const stored = runs.get(work.runId);
    return stored?.leaseId === work.leaseId && unfinished(stored.run) ? stored : undefined;
  };
  /** Finishes an exhausted run once no file runs. */
  const finishIfSettled = (stored: StoredRun) => {
    const running = files.some(
      (file) => file.runId === stored.run.runId && file.status === 'running'
    );
    if (!stored.exhausted || running) return false;
    stored.run = {
      ...stored.run,
      state: finishedStates(stored.run.progress.failed),
      finishedAt: new Date(now()),
    };
    stored.leaseId = null;
    return true;
  };
  const workOf = (stored: StoredPlan, leaseId: string): PlanningWork => ({
    planId: stored.plan.planId,
    leaseId,
    scope: stored.plan.scope,
    revision: stored.plan.revision,
    highWaterMark: stored.plan.highWaterMark,
    cursor: stored.cursor,
  });
  const add = (planId: string, page: readonly TargetSummary[]) => {
    const current = summaries.get(planId) ?? new Map<string, TargetSummary>();
    summaries.set(planId, current);
    for (const summary of page) {
      const previous = current.get(keyOf(summary));
      current.set(
        keyOf(summary),
        previous
          ? {
              ...previous,
              applicable: previous.applicable + summary.applicable,
              new: previous.new + summary.new,
              unchanged: previous.unchanged + summary.unchanged,
              retired: previous.retired + summary.retired,
            }
          : summary
      );
    }
  };
  const replayed = (idempotencyKey: string, request: string) => {
    const recorded = requests.get(idempotencyKey);
    if (!recorded) return undefined;
    const stored = plans.get(recorded.planId);
    if (recorded.request !== request || !stored) return { kind: 'idempotency-conflict' } as const;
    return { kind: 'replayed', plan: stored.plan } as const;
  };
  const port: BulkGenerationStorePort = {
    replay: (idempotencyKey, request) => Effect.sync(() => replayed(idempotencyKey, request)),
    active: () =>
      Effect.sync(() =>
        active === null ? undefined : { revision: active, targets: activeTargets }
      ),
    create: (draft) =>
      Effect.sync(() => {
        const recorded = replayed(draft.idempotencyKey, draft.request);
        if (recorded) return recorded;
        if (active !== draft.revision) return { kind: 'configuration-changed' } as const;
        const plan: Plan = {
          planId: draft.planId,
          revision: draft.revision,
          scope: draft.scope,
          highWaterMark: position,
          state: 'planning',
          assets: 0,
          createdAt: new Date(now()),
        };
        plans.set(plan.planId, { plan, cursor: 0, leaseId: null, availableAt: 0 });
        requests.set(draft.idempotencyKey, { request: draft.request, planId: plan.planId });
        add(plan.planId, draft.summaries);
        return { kind: 'created', plan } as const;
      }),
    read: (planId) =>
      Effect.sync(() => {
        const stored = plans.get(planId);
        return stored ? { plan: stored.plan, activeRevision: active } : undefined;
      }),
    summaries: (planId, after, limit) =>
      Effect.sync(() =>
        [...(summaries.get(planId)?.values() ?? [])]
          .sort(compare)
          .filter(
            (summary) =>
              !after ||
              summary.assetType > after.assetType ||
              (summary.assetType === after.assetType && summary.target > after.target)
          )
          .slice(0, limit)
      ),
    claim: (revision) =>
      Effect.sync(() => {
        if (active !== revision) return undefined;
        const at = now();
        const stored = [...plans.values()]
          .filter(
            (item) =>
              item.plan.state === 'planning' &&
              item.plan.revision === revision &&
              item.availableAt <= at
          )
          .sort((a, b) => a.availableAt - b.availableAt)[0];
        if (!stored) return undefined;
        stored.leaseId = randomUUID();
        stored.availableAt = at + leaseMs;
        return workOf(stored, stored.leaseId);
      }),
    population: (work, limit) =>
      Effect.sync(() =>
        assets
          .filter(
            (asset) =>
              !asset.deleted &&
              asset.position > work.cursor &&
              asset.position <= work.highWaterMark &&
              (work.scope.kind === 'asset-types'
                ? work.scope.assetTypes.includes(asset.assetType)
                : work.scope.assetIds.includes(asset.assetId))
          )
          .slice(0, limit)
          .map(({ assetId, assetType, position, outcomes }) => ({
            assetId,
            assetType,
            position,
            outcomes,
            quarantined: jobs.get(assetId)?.status === 'quarantined',
          }))
      ),
    record: (work, page) => {
      const stored = plans.get(work.planId);
      if (!stored || stored.leaseId !== work.leaseId || stored.plan.state !== 'planning')
        return claimLost();
      add(work.planId, page.summaries);
      stored.cursor = page.cursor;
      stored.plan = {
        ...stored.plan,
        assets: stored.plan.assets + page.assets,
        ...(page.done ? { state: 'planned', plannedAt: new Date(now()) } : {}),
      };
      if (page.done) stored.leaseId = null;
      else stored.availableAt = now() + leaseMs;
      return Effect.succeed(workOf(stored, work.leaseId));
    },
    release: (work) =>
      Effect.sync(() => {
        const stored = plans.get(work.planId);
        if (stored?.leaseId !== work.leaseId || stored.plan.state !== 'planning') return;
        stored.leaseId = null;
        stored.availableAt = now();
      }),
    start: (draft) =>
      Effect.sync(() => {
        const recorded = requests.get(draft.idempotencyKey);
        if (recorded) {
          const stored = runs.get(recorded.planId);
          if (recorded.request !== draft.request || !stored)
            return { kind: 'idempotency-conflict' } as const;
          return { kind: 'replayed', run: stored.run } as const;
        }
        const plan = plans.get(draft.planId)?.plan;
        if (!plan) return { kind: 'plan-not-found' } as const;
        const existing = [...runs.values()].find((item) => item.run.planId === draft.planId);
        if (existing) {
          requests.set(draft.idempotencyKey, {
            request: draft.request,
            planId: existing.run.runId,
          });
          return { kind: 'already-started', run: existing.run } as const;
        }
        if (plan.state !== 'planned') return { kind: 'plan-not-ready' } as const;
        if (plan.revision !== active) return { kind: 'configuration-changed' } as const;
        const overlapping = [...runs.values()]
          .filter((item) => unfinished(item.run) && overlaps(item.run.scope, plan.scope))
          .sort((a, b) => a.run.createdAt.getTime() - b.run.createdAt.getTime())[0];
        if (overlapping) return { kind: 'overlapping-run', runId: overlapping.run.runId } as const;
        const run: Run = {
          runId: draft.runId,
          planId: plan.planId,
          revision: plan.revision,
          scope: plan.scope,
          highWaterMark: plan.highWaterMark,
          state: 'planned',
          cursor: 0,
          progress: { assets: plan.assets, dispatched: 0, skipped: 0, completed: 0, failed: 0 },
          createdAt: new Date(now()),
        };
        runs.set(run.runId, { run, leaseId: null, availableAt: 0, exhausted: false });
        requests.set(draft.idempotencyKey, { request: draft.request, planId: run.runId });
        return { kind: 'started', run } as const;
      }),
    readRun: (runId, limit) =>
      Effect.sync(() => {
        const stored = runs.get(runId);
        if (!stored) return undefined;
        const own = files.filter((file) => file.runId === runId);
        return {
          run: stored.run,
          activeRevision: active,
          running: own
            .filter((file) => file.status === 'running')
            .slice(0, limit)
            .map(({ assetId, dispatchedAt }) => ({ assetId, dispatchedAt })),
          failures: own
            .filter((file) => file.status === 'failed')
            .slice(0, limit)
            .map(
              (file): FailedFile => ({
                assetId: file.assetId,
                failedAt: file.failedAt ?? new Date(0),
                failure: file.failure ?? { kind: 'exhausted' },
              })
            ),
        };
      }),
    runOf: (planId) =>
      Effect.sync(() => [...runs.values()].find((item) => item.run.planId === planId)?.run.runId),
    claimRun: (revision) =>
      Effect.sync(() => {
        if (active !== revision) return undefined;
        const at = now();
        const stored = [...runs.values()]
          .filter(
            (item) =>
              unfinished(item.run) && item.run.revision === revision && item.availableAt <= at
          )
          .sort((a, b) => a.availableAt - b.availableAt)[0];
        if (!stored) return undefined;
        stored.leaseId = randomUUID();
        stored.availableAt = at + leaseMs;
        return runWorkOf(stored, stored.leaseId);
      }),
    settle: (work) => {
      const stored = leasedRun(work);
      if (!stored) return claimLost('settle');
      let settled = 0;
      for (const file of files) {
        if (file.runId !== work.runId || file.status !== 'running') continue;
        const job = jobs.get(file.assetId);
        if (job && (job.generation < file.generation || job.status === 'pending')) continue;
        settled++;
        const failed = job?.status === 'quarantined';
        file.status = failed ? 'failed' : 'completed';
        if (failed) {
          file.failedAt = new Date(now());
          file.failure = job.failure ?? { kind: 'exhausted' };
        }
        const { progress } = stored.run;
        stored.run = {
          ...stored.run,
          progress: failed
            ? { ...progress, failed: progress.failed + 1 }
            : { ...progress, completed: progress.completed + 1 },
        };
      }
      const finished = finishIfSettled(stored);
      if (!finished) stored.availableAt = now() + leaseMs;
      return Effect.succeed({ work: runWorkOf(stored, work.leaseId), settled, finished });
    },
    dispatch: (work, page) => {
      const stored = leasedRun(work);
      if (!stored || stored.run.cursor !== work.cursor || stored.exhausted)
        return claimLost('dispatch');
      let dispatched = 0;
      for (const assetId of page.assetIds) {
        const asset = assets.find((item) => item.assetId === assetId && !item.deleted);
        const known = files.some((file) => file.runId === work.runId && file.assetId === assetId);
        if (!asset || known) continue;
        const job = jobs.get(assetId) ?? { generation: 0, status: 'pending' };
        job.generation += 1;
        job.status = 'pending';
        delete job.failure;
        jobs.set(assetId, job);
        files.push({
          runId: work.runId,
          assetId,
          generation: job.generation,
          dispatchedAt: new Date(now()),
          status: 'running',
          notified: false,
          notificationId: randomUUID(),
        });
        dispatched++;
      }
      const { progress } = stored.run;
      stored.run = {
        ...stored.run,
        state: 'running',
        cursor: page.cursor,
        progress: {
          ...progress,
          dispatched: progress.dispatched + dispatched,
          skipped: progress.skipped + page.skipped + (page.assetIds.length - dispatched),
        },
      };
      stored.exhausted = page.done;
      const finished = finishIfSettled(stored);
      if (!finished) stored.availableAt = now() + leaseMs;
      return Effect.succeed({ work: runWorkOf(stored, work.leaseId), finished });
    },
    releaseRun: (work) =>
      Effect.sync(() => {
        const stored = leasedRun(work);
        if (!stored) return;
        stored.leaseId = null;
        stored.availableAt = now();
      }),
    pendingAlerts: (applicationIds) =>
      Effect.sync(() => {
        const unnotified = files
          .filter((file) => file.status === 'failed' && !file.notified)
          .map((file) => ({
            file,
            applicationId:
              assets.find((asset) => asset.assetId === file.assetId)?.applicationId ?? '',
          }));
        return {
          alerts: unnotified
            .filter((item) => applicationIds.includes(item.applicationId))
            .map(({ file, applicationId }) => ({
              runId: file.runId,
              assetId: file.assetId,
              applicationId,
              notificationId: file.notificationId,
            })),
          unroutable: unnotified.filter((item) => !applicationIds.includes(item.applicationId))
            .length,
        };
      }),
    alerted: (alert) =>
      Effect.sync(() => {
        const file = files.find(
          (item) => item.runId === alert.runId && item.notificationId === alert.notificationId
        );
        if (file) file.notified = true;
      }),
  };
  return {
    port,
    activate: (revision: string, targets: Readonly<Record<string, readonly string[]>> = {}) => {
      active = revision;
      activeTargets = targets;
    },
    addAsset: (
      assetType: string,
      outcomes: PopulationAsset['outcomes'] = [],
      applicationId = 'wallpaper'
    ) => {
      const assetId = `asset_${randomUUID()}`;
      position += 1;
      assets.push({ assetId, applicationId, assetType, position, deleted: false, outcomes });
      return assetId;
    },
    /** How often per-Asset generation was scheduled for the Asset. */
    schedules: (assetId: string) => jobs.get(assetId)?.generation ?? 0,
    /** Per-Asset generation exhausted its attempts before any run. */
    quarantine: (assetId: string) => {
      jobs.set(assetId, { generation: 1, status: 'quarantined', failure: { kind: 'exhausted' } });
    },
    /** Per-Asset generation scheduled again, as a Source change does. */
    reschedule: (assetId: string) => {
      const job = jobs.get(assetId) ?? { generation: 0, status: 'pending' };
      job.generation += 1;
      job.status = 'pending';
      jobs.set(assetId, job);
    },
    /** Per-Asset generation finished its latest schedule, completed or quarantined. */
    finishGeneration: (assetId: string, failure?: FileFailure) => {
      const job = jobs.get(assetId);
      if (!job) throw new Error('Expected scheduled generation');
      job.status = failure ? 'quarantined' : 'completed';
      if (failure) job.failure = failure;
      else delete job.failure;
    },
    /** Asset IDs whose latest schedule has not finished. */
    pendingGenerations: () =>
      [...jobs.entries()].filter(([, job]) => job.status === 'pending').map(([assetId]) => assetId),
    deleteAsset: (assetId: string) => {
      const asset = assets.find((item) => item.assetId === assetId);
      if (asset) asset.deleted = true;
    },
  };
}
