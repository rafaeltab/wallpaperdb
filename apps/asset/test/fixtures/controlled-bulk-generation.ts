import { randomUUID } from 'node:crypto';
import { Effect } from 'effect';
import {
  BulkGenerationFailure,
  type BulkGenerationStorePort,
  type FileFailure,
  type Plan,
  type PlanningWork,
  type PlanScope,
  type PopulationAsset,
  type TargetSummary,
} from '../../src/capabilities/bulk-generation/index.js';
import {
  controlledRuns,
  type Job,
  type OwnedAsset,
  type Requests,
} from './controlled-bulk-generation-runs.js';

interface StoredPlan {
  plan: Plan;
  cursor: number;
  leaseId: string | null;
  availableAt: number;
}
const keyOf = (summary: { assetType: string; target: string }) =>
  `${summary.assetType}\u0000${summary.target}`;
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
  const requests: Requests = new Map();
  const summaries = new Map<string, Map<string, TargetSummary>>();
  const jobs = new Map<string, Job>();
  const claimLost = () =>
    Effect.fail(new BulkGenerationFailure({ operation: 'record', cause: 'claim-lost' }));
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
    const stored = plans.get(recorded.resourceId);
    if (recorded.request !== request || !stored) return { kind: 'idempotency-conflict' } as const;
    return { kind: 'replayed', plan: stored.plan } as const;
  };
  const runs = controlledRuns({
    now,
    leaseMs,
    active: () => active,
    assets,
    jobs,
    requests,
    plan: (planId) => plans.get(planId)?.plan,
    overlaps,
  });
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
        requests.set(draft.idempotencyKey, { request: draft.request, resourceId: plan.planId });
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
    ...runs.port,
  };
  return {
    port,
    /** Activation moves every run bound to another revision that may still dispatch to
     * `needs-replan`, as the lifecycle's activation does. */
    activate: (revision: string, targets: Readonly<Record<string, readonly string[]>> = {}) => {
      active = revision;
      activeTargets = targets;
      runs.activated(revision);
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
