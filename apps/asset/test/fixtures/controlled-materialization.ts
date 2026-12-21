import { randomUUID } from 'node:crypto';
import { Effect } from 'effect';
import {
  MaterializationFailure,
  type MaterializationStorePort,
  type MaterializationWork,
  type PendingWrite,
  type Settlement,
  type TargetReport,
} from '../../src/capabilities/materialization/index.js';

interface Job {
  readonly assetId: string;
  readonly applicationId: string;
  status: 'pending' | 'running' | 'completed' | 'quarantined';
  generation: number;
  attempts: number;
  availableAt: number;
  leaseId: string | null;
  notified: boolean;
  notificationId: string;
}

/** In-memory reconciliation responsibilities with the production adapter's lease, retry,
 * quarantine and settlement rules. `schedule` stands in for Source acceptance. */
export function controlledMaterializationStore(
  options: {
    readonly revision?: () => string;
    readonly maxAttempts?: number;
    readonly leaseMs?: number;
    readonly now?: () => number;
    /** Removes the Asset's recorded outputs with these identities, returning those it held. */
    readonly retireRecorded?: (assetId: string, ids: readonly string[]) => readonly PendingWrite[];
  } = {}
) {
  const maxAttempts = options.maxAttempts ?? 3;
  const leaseMs = options.leaseMs ?? 30000;
  const now = options.now ?? Date.now;
  const jobs = new Map<string, Job>();
  const outcomes = new Map<string, readonly TargetReport[]>();
  const writes = new Map<string, Map<string, PendingWrite>>();
  const claimLost = () =>
    Effect.fail(new MaterializationFailure({ operation: 'lease', cause: 'claim-lost' }));
  const held = (work: MaterializationWork) => {
    const job = jobs.get(work.assetId);
    return job?.status === 'running' && job.leaseId === work.leaseId ? job : undefined;
  };
  const settle = (work: MaterializationWork, { reports, settled }: Settlement) => {
    outcomes.set(
      work.assetId,
      [...reports].sort((a, b) => (a.target < b.target ? -1 : 1))
    );
    for (const id of settled) writes.get(work.assetId)?.delete(id);
  };
  const pending = (assetId: string) => {
    const existing = writes.get(assetId) ?? new Map<string, PendingWrite>();
    writes.set(assetId, existing);
    return existing;
  };
  const release = (job: Job, work: MaterializationWork, next: () => void) => {
    if (job.generation !== work.generation)
      Object.assign(job, { status: 'pending', attempts: 0, availableAt: 0 });
    else next();
    job.leaseId = null;
  };
  const port: MaterializationStorePort = {
    claim: (revision, limit) =>
      Effect.sync(() => {
        if (revision !== (options.revision?.() ?? revision)) return [];
        const at = now();
        for (const job of jobs.values())
          if (job.status === 'running' && job.availableAt <= at && job.attempts >= maxAttempts)
            Object.assign(job, { status: 'quarantined', leaseId: null });
        return [...jobs.values()]
          .filter(
            (job) =>
              (job.status === 'pending' || job.status === 'running') &&
              job.availableAt <= at &&
              job.attempts < maxAttempts
          )
          .sort((a, b) => a.availableAt - b.availableAt || (a.assetId < b.assetId ? -1 : 1))
          .slice(0, limit)
          .map((job) => {
            Object.assign(job, {
              status: 'running',
              leaseId: randomUUID(),
              attempts: job.attempts + 1,
              availableAt: at + leaseMs,
            });
            return {
              assetId: job.assetId,
              applicationId: job.applicationId,
              leaseId: job.leaseId ?? '',
              attempts: job.attempts,
              generation: job.generation,
            };
          });
      }),
    renew: (work) =>
      Effect.suspend(() => {
        const job = held(work);
        if (!job) return claimLost();
        job.availableAt = now() + leaseMs;
        return Effect.void;
      }),
    pendingWrites: (work) => Effect.sync(() => [...(writes.get(work.assetId)?.values() ?? [])]),
    writing: (work, write) =>
      Effect.suspend(() => {
        if (!held(work)) return claimLost();
        const writing = pending(work.assetId);
        if (!writing.has(write.materializedId)) writing.set(write.materializedId, write);
        return Effect.void;
      }),
    retire: (work, revision, ids) =>
      Effect.suspend(() => {
        const job = held(work);
        if (!job) return claimLost();
        const superseded = revision !== (options.revision?.() ?? revision);
        if (job.generation !== work.generation || superseded || ids.length === 0)
          return Effect.succeed([]);
        const retired = [...(options.retireRecorded?.(work.assetId, ids) ?? [])].sort((a, b) =>
          a.materializedId < b.materializedId ? -1 : 1
        );
        const writing = pending(work.assetId);
        for (const write of retired)
          if (!writing.has(write.materializedId)) writing.set(write.materializedId, write);
        return Effect.succeed(retired);
      }),
    finished: (work, _revision, settlement) =>
      Effect.sync(() => {
        const job = held(work);
        if (!job) return;
        settle(work, settlement);
        const failed = settlement.reports.some((report) => report.outcome.kind === 'failed');
        release(job, work, () => {
          if (failed) job.status = 'quarantined';
          else if (settlement.unfinished)
            Object.assign(job, { status: 'pending', attempts: 0, availableAt: 0 });
          else job.status = 'completed';
        });
      }),
    failed: (work, _revision, settlement) =>
      Effect.sync(() => {
        const job = held(work);
        if (!job) return;
        if (settlement) settle(work, settlement);
        release(job, work, () => {
          if (work.attempts >= maxAttempts) job.status = 'quarantined';
          else Object.assign(job, { status: 'pending', availableAt: now() });
        });
      }),
    deferred: (work, retryAt) =>
      Effect.sync(() => {
        const job = held(work);
        if (!job) return;
        release(job, work, () =>
          Object.assign(job, {
            status: 'pending',
            attempts: Math.max(0, job.attempts - 1),
            availableAt: retryAt,
          })
        );
      }),
    pendingAlerts: (applicationIds) =>
      Effect.sync(() => {
        const unnotified = [...jobs.values()].filter(
          (job) => job.status === 'quarantined' && !job.notified
        );
        return {
          alerts: unnotified
            .filter((job) => applicationIds.includes(job.applicationId))
            .map(({ assetId, applicationId, notificationId, attempts }) => ({
              assetId,
              applicationId,
              notificationId,
              attempts,
            })),
          unroutable: unnotified.filter((job) => !applicationIds.includes(job.applicationId))
            .length,
        };
      }),
    alerted: (alert) =>
      Effect.sync(() => {
        const job = jobs.get(alert.assetId);
        if (job?.status === 'quarantined' && job.notificationId === alert.notificationId)
          job.notified = true;
      }),
    announce: () => Effect.succeed(0),
    outcomes: (assetId) => Effect.sync(() => outcomes.get(assetId) ?? []),
  };
  return {
    port,
    schedule: (assetId: string, applicationId = 'wallpaper') => {
      const job = jobs.get(assetId);
      if (!job) {
        jobs.set(assetId, {
          assetId,
          applicationId,
          status: 'pending',
          generation: 1,
          attempts: 0,
          availableAt: 0,
          leaseId: null,
          notified: false,
          notificationId: randomUUID(),
        });
        return;
      }
      job.generation++;
      Object.assign(job, { attempts: 0, notified: false, notificationId: randomUUID() });
      if (job.status !== 'running') Object.assign(job, { status: 'pending', availableAt: 0 });
    },
  };
}
