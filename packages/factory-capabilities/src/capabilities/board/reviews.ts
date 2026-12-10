import { type Delivery, executionInProgress, type Status } from '../job/index.js';
import type { ScheduleSnapshot } from '../observe/index.js';
import { jobObservationFailed, stageActivityBlocked } from './job-activity.js';
import type { FactoryActivity } from './contract/model.js';
import { timestamp } from './values.js';
import * as messages from './messages.js';

type Job = Extract<Status, { kind: 'job' }>;
type ReviewExecution = Extract<Job['execution'], { kind: 'found' }>;

export function managedReviews(input: ScheduleSnapshot): FactoryActivity['items'][number][] {
  return input.jobs.flatMap((job) => {
    if (
      job.kind !== 'job' ||
      !reviewAdmitted(input, job) ||
      !reviewDelivery(job.delivery) ||
      !reviewExecution(job.execution)
    )
      return [];
    return [reviewItem(job, job.delivery, job.execution)];
  });
}

function reviewAdmitted(input: ScheduleSnapshot, job: Job) {
  const control = input.localWork.find((work) => work.intent?.id === job.intent.id)?.control;
  return (
    input.state.admissions.some((admission) => admission.issue === job.intent.issue) &&
    !stageActivityBlocked(control, job.stageIndex) &&
    !jobObservationFailed(input.observations, job.intent.id)
  );
}

function reviewDelivery(delivery: Delivery | undefined): delivery is Delivery {
  return (
    delivery?.stage === 'review' &&
    !delivery.ready &&
    !delivery.landed &&
    delivery.active !== false &&
    !delivery.question &&
    (delivery.activity === undefined || delivery.activity === 'repairing')
  );
}

function reviewExecution(execution: Job['execution']): execution is ReviewExecution {
  return (
    execution.kind === 'found' &&
    (['running', 'waiting'].includes(execution.status) || executionInProgress(execution)) &&
    !execution.question
  );
}

function reviewItem(
  job: Job,
  delivery: Delivery,
  execution: ReviewExecution
): FactoryActivity['items'][number] {
  return {
    id: `review:${job.intent.id}:${execution.run?.id ?? execution.threadId}`,
    category: 'reviewing',
    lifecycle: 'current',
    issue: job.intent.issue,
    pullRequest:
      delivery.pr?.kind === 'found' ? Number(delivery.pr.url.split('/').at(-1)) || null : null,
    startedAt: timestamp(execution.run?.startedAt),
    reason: delivery.ciRepair
      ? messages.reviewingCiRepairs
      : messages.independentlyReviewingAdmittedIssue,
  };
}
