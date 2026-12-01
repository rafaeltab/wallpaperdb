import { Effect, Layer } from 'effect';
import { Observations, type ScheduleSnapshot } from '../observe/index.js';
import { Scheduler } from '../plan/index.js';
import { ReconciliationReset, type ReconciliationResetTarget } from './contract.js';

export const ReconciliationResetLive = Layer.effect(
  ReconciliationReset,
  Effect.gen(function* () {
    const observations = yield* Observations;
    const scheduler = yield* Scheduler;
    const readTarget = (issue: number) =>
      Effect.map(observations.schedule(), (snapshot) => reconciliationResetTarget(snapshot, issue));
    return {
      target: readTarget,
      reset: (issue, target) =>
        Effect.gen(function* () {
          const current = yield* readTarget(issue);
          if (
            !current ||
            current.jobId !== target.jobId ||
            current.index !== target.index ||
            current.runId !== target.runId ||
            current.revision !== target.revision
          )
            return 'stale' as const;
          const result = yield* scheduler.resume({ ...target, resetReconciliation: true });
          if (result.kind === 'occupied') return 'occupied' as const;
          return result.kind === 'job' ? ('reset' as const) : ('stale' as const);
        }),
    };
  })
);

function reconciliationResetTarget(
  snapshot: ScheduleSnapshot,
  issue: number
): ReconciliationResetTarget | undefined {
  const current = snapshot.jobs.find((job) => job.kind === 'job' && job.intent.issue === issue);
  if (
    current?.kind !== 'job' ||
    current.delivery?.activity !== 'manual-recovery' ||
    current.stageIndex === undefined ||
    current.execution.kind !== 'found' ||
    !current.execution.run
  )
    return;
  const work = snapshot.localWork.find((job) => job.intent?.id === current.intent.id);
  if (!work || work.control.revision !== current.controlRevision) return;
  return {
    jobId: current.intent.id,
    index: current.stageIndex,
    runId: current.execution.run.id,
    revision: work.control.revision,
  };
}
