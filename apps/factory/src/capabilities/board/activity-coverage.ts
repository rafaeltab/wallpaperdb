import { executionInProgress, type RecoveryStatus } from '../job/index.js';
import type { ScheduleSnapshot } from '../observe/index.js';
import { jobObservationFailed } from './job-activity.js';
import type { ActivityCategory, FactoryActivity } from './model.js';

const categories: readonly ActivityCategory[] = [
  'implementing',
  'reviewing',
  'publishing',
  'restacking',
  'recovering',
  'waiting-for-ci',
  'waiting-for-answers',
];

/** Coverage describes observed lifecycles, independently of delivery acceptance. */
export function managedCoverage(input: ScheduleSnapshot, items: FactoryActivity['items']) {
  const recoveries = observedRecoveries(input);
  const admissions = admissionCoverage(input, items);
  const recovery = recoveryCoverage(recoveries);
  const complete = admissions.complete && recovery.complete && claimsCovered(input, recoveries);
  const uncertainty: string[] = [];
  if (!complete) uncertainty.push('Managed execution or wait coverage is incomplete.');
  // Stopped work awaiting reconciliation is a known state, reported apart from coverage.
  const unresolved = [...new Set([...admissions.unresolved, ...recovery.unresolved])].sort(
    (a, b) => a - b
  );
  return { complete, categories, uncertainty, unresolved };
}

function observedRecoveries(input: ScheduleSnapshot) {
  // Live restack facts supersede cached facts for that owner, but the cache also
  // contains independent publication and boundary recoveries absent from restacks.
  const live = input.restackActivities ?? [];
  const retained = input.recoveries ?? [];
  return [
    ...live,
    ...retained.filter(
      (recovery) =>
        !live.some((current) => current.issue === recovery.issue && current.pr === recovery.pr)
    ),
  ];
}

function admissionCoverage(input: ScheduleSnapshot, items: FactoryActivity['items']) {
  let complete = true;
  const unresolved: number[] = [];
  for (const { issue } of input.state.admissions) {
    if (inactiveAdmission(input, issue)) continue;
    const job = observedJob(input, issue);
    if (!job) {
      complete = false;
      continue;
    }
    if (job.delivery.activity === 'manual-recovery') unresolved.push(issue);
    if (items.some((item) => item.issue === issue)) continue;
    // A provider-limited job is held for T3 or a maintainer, not awaiting reconciliation.
    if (job.delivery.activity === 'provider-limited') continue;
    if (executionStopped(job.execution)) {
      if (!job.delivery.ready && !job.delivery.landed) unresolved.push(issue);
    } else {
      complete = false;
    }
  }
  return { complete, unresolved };
}

function inactiveAdmission(input: ScheduleSnapshot, issue: number) {
  const control = input.localWork.find((work) => work.intent?.issue === issue)?.control;
  return control && (control.cancelled || control.released || control.retirement);
}

function observedJob(input: ScheduleSnapshot, issue: number) {
  const job = input.jobs.find(
    (candidate) => candidate.kind === 'job' && candidate.intent.issue === issue
  );
  if (
    job?.kind !== 'job' ||
    !job.delivery ||
    jobObservationFailed(input.observations, job.intent.id)
  )
    return undefined;
  const execution = job.execution;
  return execution.kind === 'found' || execution.kind === 'unverified'
    ? { delivery: job.delivery, execution }
    : undefined;
}

function executionStopped(execution: { status: string; backgroundTasks?: number }) {
  return (
    !executionInProgress(execution) &&
    ['completed', 'idle', 'cancelled', 'rolled_back', 'failed', 'interrupted'].includes(
      execution.status
    )
  );
}

function recoveryCoverage(recoveries: readonly RecoveryStatus[]) {
  let complete = true;
  const unresolved: number[] = [];
  for (const recovery of recoveries) {
    if (recovery.phase === 'complete') continue;
    if (recovery.phase === undefined || recovery.bindingAvailable === false) complete = false;
    else if (recovery.phase === 'manual-recovery') unresolved.push(recovery.issue);
    else if (recovery.phase === 'awaiting-answer' && (!recovery.questionId || !recovery.question))
      complete = false;
  }
  return { complete, unresolved };
}

function claimsCovered(input: ScheduleSnapshot, recoveries: readonly RecoveryStatus[]) {
  const claims = [
    ...(input.state.recovering ?? []),
    ...(input.state.resuming ?? []).map((claim) => claim.issue),
  ];
  return claims.every((issue) => {
    const recovery = recoveries.find((owner) => owner.issue === issue);
    return (
      input.reconciliation?.some((owner) => owner.issue === issue) ||
      Boolean(recovery?.phase && recovery.bindingAvailable !== false)
    );
  });
}
