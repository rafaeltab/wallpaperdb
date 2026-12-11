import { executionInProgress } from '../job/index.js';
import type { ScheduleSnapshot } from '../observe/index.js';
import { jobObservationFailed } from './job-activity.js';
import type { ActivityCategory, FactoryActivity } from './contract/model.js';
import * as messages from './messages.js';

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
  const admissions = admissionCoverage(input, items);
  const complete = admissions.complete && claimsCovered(input);
  const uncertainty: string[] = [];
  if (!complete) uncertainty.push(messages.managedCoverageIncomplete);
  // Stopped work awaiting reconciliation is a known state, reported apart from coverage.
  const unresolved = [...new Set(admissions.unresolved)].sort((a, b) => a - b);
  return { complete, categories, uncertainty, unresolved };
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

function claimsCovered(input: ScheduleSnapshot) {
  return (input.state.resuming ?? []).every(
    (claim) => input.reconciliation?.some((owner) => owner.issue === claim.issue) ?? false
  );
}
