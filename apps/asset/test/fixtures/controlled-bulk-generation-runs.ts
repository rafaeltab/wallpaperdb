import { randomUUID } from 'node:crypto';
import { Effect } from 'effect';
import {
  BulkGenerationFailure,
  type BulkGenerationStorePort,
  type ControlOutcome,
  type FailedFile,
  type FileFailure,
  type Plan,
  type PlanScope,
  type PopulationAsset,
  type Run,
  type RunWork,
} from '../../src/capabilities/bulk-generation/index.js';

/** The per-Asset generation responsibility a run schedules. */
export interface Job {
  generation: number;
  status: 'pending' | 'completed' | 'quarantined';
  failure?: FileFailure;
}
export interface OwnedAsset {
  readonly assetId: string;
  readonly applicationId: string;
  readonly assetType: string;
  readonly position: number;
  deleted: boolean;
  outcomes: PopulationAsset['outcomes'];
}
/** Idempotency records shared by every bulk generation mutation. */
export type Requests = Map<string, { readonly request: string; readonly resourceId: string }>;
/** What the run operations share with the plans and other capabilities of the fake. */
export interface ControlledWorld {
  readonly now: () => number;
  readonly leaseMs: number;
  readonly active: () => string | null;
  readonly assets: readonly OwnedAsset[];
  readonly jobs: Map<string, Job>;
  readonly requests: Requests;
  readonly plan: (planId: string) => Plan | undefined;
  readonly overlaps: (a: PlanScope, b: PlanScope) => boolean;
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
type RunOperations = Pick<
  BulkGenerationStorePort,
  | 'start'
  | 'pause'
  | 'resume'
  | 'readRun'
  | 'runOf'
  | 'claimRun'
  | 'settle'
  | 'dispatch'
  | 'releaseRun'
  | 'pendingAlerts'
  | 'alerted'
>;

const unfinished = (run: Run) =>
  run.state !== 'completed' && run.state !== 'completed-with-failures';
/** Runs that may still dispatch, so overlapping starts wait for them. */
const blocking = (run: Run) => unfinished(run) && run.state !== 'needs-replan';
const dispatching = (run: Run) => run.state === 'planned' || run.state === 'running';
const finishedStates = (failed: number) =>
  failed > 0 ? ('completed-with-failures' as const) : ('completed' as const);
const claimLost = (operation: string) =>
  Effect.fail(new BulkGenerationFailure({ operation, cause: 'claim-lost' }));

/** In-memory runs with the production adapter's start, control, lease, cursor and settle rules. */
export function controlledRuns(world: ControlledWorld) {
  const { now, leaseMs, assets, jobs, requests } = world;
  const runs = new Map<string, StoredRun>();
  const files: RunFile[] = [];
  const runningOf = (runId: string) =>
    files.filter((file) => file.runId === runId && file.status === 'running').length;
  const runWorkOf = (stored: StoredRun, leaseId: string): RunWork => ({
    runId: stored.run.runId,
    leaseId,
    revision: stored.run.revision,
    state: stored.run.state,
    scope: stored.run.scope,
    highWaterMark: stored.run.highWaterMark,
    cursor: stored.run.cursor,
    running: runningOf(stored.run.runId),
    exhausted: stored.exhausted,
  });
  const leasedRun = (work: RunWork) => {
    const stored = runs.get(work.runId);
    return stored?.leaseId === work.leaseId && unfinished(stored.run) ? stored : undefined;
  };
  /** Once no file runs, finishes an exhausted run, pauses a pausing one and releases one
   * needing a replan. */
  const finishIfSettled = (stored: StoredRun) => {
    const { state } = stored.run;
    if (runningOf(stored.run.runId) > 0) return false;
    // A pausing run pauses even with nothing left: resuming it then completes it.
    if (stored.exhausted && dispatching(stored.run))
      stored.run = {
        ...stored.run,
        state: finishedStates(stored.run.progress.failed),
        finishedAt: new Date(now()),
      };
    else if (state === 'pausing') stored.run = { ...stored.run, state: 'paused' };
    else if (state !== 'needs-replan') return false;
    stored.leaseId = null;
    stored.availableAt = now();
    return true;
  };
  const setState = (stored: StoredRun, state: Run['state']) => {
    stored.run = { ...stored.run, state };
  };
  /** Pausing or resuming under an idempotency key, as the production adapter does. */
  const control =
    (move: (stored: StoredRun) => ControlOutcome) =>
    (draft: Parameters<RunOperations['pause']>[0]) =>
      Effect.sync((): ControlOutcome => {
        const recorded = requests.get(draft.idempotencyKey);
        if (recorded) {
          const stored = runs.get(recorded.resourceId);
          if (recorded.request !== draft.request || !stored)
            return { kind: 'idempotency-conflict' };
          return { kind: 'replayed', run: stored.run };
        }
        const stored = runs.get(draft.runId);
        if (!stored) return { kind: 'run-not-found' };
        if (!unfinished(stored.run)) return { kind: 'run-finished' };
        const outcome = move(stored);
        if (outcome.kind === 'changed' || outcome.kind === 'unchanged')
          requests.set(draft.idempotencyKey, {
            request: draft.request,
            resourceId: stored.run.runId,
          });
        return outcome;
      });

  const port: RunOperations = {
    start: (draft) =>
      Effect.sync(() => {
        const recorded = requests.get(draft.idempotencyKey);
        if (recorded) {
          const stored = runs.get(recorded.resourceId);
          if (recorded.request !== draft.request || !stored)
            return { kind: 'idempotency-conflict' } as const;
          return { kind: 'replayed', run: stored.run } as const;
        }
        const plan = world.plan(draft.planId);
        if (!plan) return { kind: 'plan-not-found' } as const;
        const existing = [...runs.values()].find((item) => item.run.planId === draft.planId);
        if (existing) {
          requests.set(draft.idempotencyKey, {
            request: draft.request,
            resourceId: existing.run.runId,
          });
          return { kind: 'already-started', run: existing.run } as const;
        }
        if (plan.state !== 'planned') return { kind: 'plan-not-ready' } as const;
        if (plan.revision !== world.active()) return { kind: 'configuration-changed' } as const;
        const overlapping = [...runs.values()]
          .filter((item) => blocking(item.run) && world.overlaps(item.run.scope, plan.scope))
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
        requests.set(draft.idempotencyKey, { request: draft.request, resourceId: run.runId });
        return { kind: 'started', run } as const;
      }),
    pause: control((stored) => {
      if (stored.run.state === 'needs-replan') return { kind: 'needs-replan' };
      if (!dispatching(stored.run)) return { kind: 'unchanged', run: stored.run };
      setState(stored, runningOf(stored.run.runId) > 0 ? 'pausing' : 'paused');
      return { kind: 'changed', run: stored.run };
    }),
    resume: control((stored) => {
      if (dispatching(stored.run)) return { kind: 'unchanged', run: stored.run };
      if (stored.run.state === 'needs-replan') return { kind: 'needs-replan' };
      const progressed = stored.run.cursor > 0 || stored.run.progress.dispatched > 0;
      setState(stored, progressed ? 'running' : 'planned');
      return { kind: 'changed', run: stored.run };
    }),
    readRun: (runId, limit) =>
      Effect.sync(() => {
        const stored = runs.get(runId);
        if (!stored) return undefined;
        const own = files.filter((file) => file.runId === runId);
        return {
          run: stored.run,
          activeRevision: world.active(),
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
        if (world.active() !== revision) return undefined;
        const at = now();
        const stored = [...runs.values()]
          .filter(
            (item) =>
              item.availableAt <= at &&
              ((['planned', 'running', 'pausing'].includes(item.run.state) &&
                item.run.revision === revision) ||
                // Files dispatched before a replan still settle, under any revision.
                (item.run.state === 'needs-replan' && runningOf(item.run.runId) > 0))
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
      if (stored && !dispatching(stored.run)) {
        // Paused or replaced since the claim: the run's next pass only settles.
        stored.leaseId = null;
        stored.availableAt = now();
        return Effect.succeed({ work: runWorkOf(stored, work.leaseId), finished: true });
      }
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
    /** Activation moves every run bound to another revision that may still dispatch to
     * `needs-replan`, as the lifecycle's activation does. */
    activated: (revision: string) => {
      for (const stored of runs.values())
        if (blocking(stored.run) && stored.run.revision !== revision)
          setState(stored, 'needs-replan');
    },
  };
}
