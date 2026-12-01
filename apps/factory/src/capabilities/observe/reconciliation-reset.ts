import type { ReconciliationResetTarget } from '../plan/index.js';
import type { ScheduleSnapshot } from './contract.js';

export function reconciliationResetTarget(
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
