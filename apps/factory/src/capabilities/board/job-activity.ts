import { type Control, type Delivery, executionInProgress, type Status } from '../job/index.js';
import type { ScheduleSnapshot } from '../observe/index.js';
import type { FactoryActivity } from './model.js';
import { timestamp } from './values.js';

type Job = Extract<Status, { kind: 'job' }>;
type Item = FactoryActivity['items'][number];
type RunningJob = Job & {
  execution: Extract<Job['execution'], { kind: 'found' }>;
  delivery: Delivery;
};

export function appendImplementationActivities(input: ScheduleSnapshot, items: Item[]) {
  for (const admission of input.state.admissions) {
    const job = input.jobs.find(
      (candidate) => candidate.kind === 'job' && candidate.intent.issue === admission.issue
    );
    const control = input.localWork.find((work) => work.intent?.issue === admission.issue)?.control;
    if (control?.cancelled || control?.released || !job || !implementing(job)) continue;
    if (jobObservationFailed(input.observations, job.intent.id)) continue;
    items.push(implementationItem(job));
  }
}

export function jobObservationFailed(
  observations: ScheduleSnapshot['observations'],
  jobId: string
) {
  const observation = observations.items?.[`job:${jobId}`];
  return (
    observation?.failedAt !== undefined && observation.failedAt >= (observation.observedAt ?? 0)
  );
}

function implementationItem(job: RunningJob): Item {
  const { execution, delivery } = job;
  return {
    id: `implementation:${job.intent.id}:${execution.run?.id ?? execution.threadId}`,
    category: 'implementing',
    lifecycle: 'current',
    issue: job.intent.issue,
    pullRequest:
      delivery.pr?.kind === 'found' ? Number(delivery.pr.url.split('/').at(-1)) || null : null,
    startedAt: timestamp(execution.run?.startedAt),
    reason:
      delivery.activity === 'repairing' || delivery.stage === 'babysitting'
        ? 'Repairing managed code'
        : 'Implementing admitted issue',
  };
}

function implementing(job: Status): job is RunningJob {
  if (job.kind !== 'job' || job.execution.kind !== 'found') return false;
  const delivery = job.delivery;
  if (
    !delivery ||
    (delivery.ciRepair && job.execution.status === 'queued') ||
    delivery.ready ||
    delivery.landed ||
    delivery.active === false ||
    delivery.question
  )
    return false;
  return (
    (['running', 'preparing', 'queued', 'starting'].includes(job.execution.status) ||
      executionInProgress(job.execution)) &&
    implementingStage(delivery)
  );
}

function implementingStage(delivery: Delivery) {
  if (delivery.activity === 'repairing')
    return ['ci', 'babysitting', 'implementation'].includes(delivery.stage);
  const continuing =
    delivery.activity === 'continuation-pending' || delivery.activity === 'resume-pending';
  if (delivery.stage === 'babysitting') return continuing;
  return delivery.stage === 'implementation' && (!delivery.activity || continuing);
}

export function appendPublicationActivities(
  input: ScheduleSnapshot,
  items: Item[],
  restackPRs: ReadonlySet<string>
) {
  for (const job of input.jobs) {
    if (
      job.kind !== 'job' ||
      !input.state.admissions.some((admission) => admission.issue === job.intent.issue)
    )
      continue;
    const control = input.localWork.find((work) => work.intent?.id === job.intent.id)?.control;
    const delivery = job.delivery;
    if (
      stageActivityBlocked(control, job.stageIndex) ||
      !publishingDelivery(delivery, restackPRs) ||
      !publishingExecution(job)
    )
      continue;
    items.push({
      id: `publication:${job.intent.id}:${job.stageIndex ?? 'unknown'}`,
      category: 'publishing',
      lifecycle: 'current',
      issue: job.intent.issue,
      pullRequest: null,
      startedAt:
        job.publicationStartedAt === undefined ? null : timestamp(job.publicationStartedAt),
      reason:
        delivery.activity === 'repairing'
          ? 'Publishing reviewed repair'
          : 'Publishing reviewed issue changes',
    });
  }
}

export function stageActivityBlocked(control: Control | undefined, stageIndex: Job['stageIndex']) {
  return (
    control &&
    (control.cancelled ||
      control.released ||
      control.retirement ||
      (control.parked !== undefined && control.parked.index === stageIndex) ||
      control.dependencyRecovery)
  );
}

function publishingDelivery(
  delivery: Delivery | undefined,
  restackPRs: ReadonlySet<string>
): delivery is Delivery {
  return (
    delivery?.stage === 'publication' &&
    !delivery.ready &&
    !delivery.landed &&
    delivery.active !== false &&
    !(delivery.pr?.kind === 'found' && restackPRs.has(delivery.pr.url)) &&
    (delivery.activity === undefined ||
      ['repairing', 'waiting-for-github'].includes(delivery.activity))
  );
}

function publishingExecution(job: Job) {
  const execution = job.execution;
  if (execution.kind === 'found')
    return ['running', 'waiting'].includes(execution.status) || executionInProgress(execution);
  return (
    execution.kind === 'ambiguous' &&
    job.acknowledgement?.stage === 'publication' &&
    job.acknowledgement.index === job.stageIndex
  );
}
