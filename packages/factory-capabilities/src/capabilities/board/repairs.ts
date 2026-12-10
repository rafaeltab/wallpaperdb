import { type Delivery, executionInProgress, type Stage, type Status } from '../job/index.js';
import type { ScheduleSnapshot } from '../observe/index.js';
import type { ActivityCategory, FactoryActivity } from './contract/model.js';
import * as messages from './messages.js';

type Job = Extract<Status, { kind: 'job' }>;

// Only CI-repair-origin delivery is instrumented here, not general delivery categories.
const responsibility: Partial<Record<Stage, { category: ActivityCategory; reason: string }>> = {
  implementation: { category: 'implementing', reason: messages.repairingManagedCiFailures },
  babysitting: { category: 'implementing', reason: messages.repairingManagedCiFailures },
  publication: { category: 'publishing', reason: messages.publishingCiRepairs },
};
export function managedRepairs(input: ScheduleSnapshot): FactoryActivity['items'][number][] {
  return input.jobs.flatMap((job) => {
    if (job.kind !== 'job') return [];
    const delivery = job.delivery;
    if (!activeRepairDelivery(delivery)) return [];
    const current = responsibility[delivery.stage];
    if (!current || !repairRetainsAuthority(input, job) || !repairExecuting(job.execution))
      return [];
    return [
      {
        id: `ci-repair:${job.intent.id}:${job.stageIndex ?? 'unknown'}:${delivery.stage}`,
        ...current,
        lifecycle: 'current' as const,
        issue: job.intent.issue,
        pullRequest:
          delivery.pr?.kind === 'found' ? Number(delivery.pr.url.split('/').at(-1)) : null,
        // Admission/stage entry cannot establish when this observed repair run actually started.
        startedAt: null,
      },
    ];
  });
}

function activeRepairDelivery(delivery: Delivery | undefined): delivery is Delivery {
  return Boolean(
    delivery?.ciRepair && !delivery.ready && !delivery.landed && delivery.active !== false
  );
}

function repairRetainsAuthority(input: ScheduleSnapshot, job: Job) {
  const control = input.localWork.find((work) => work.intent?.id === job.intent.id)?.control;
  return (
    !control?.cancelled &&
    !control?.released &&
    !control?.retirement &&
    input.state.admissions.some((admission) => admission.issue === job.intent.issue)
  );
}

function repairExecuting(execution: Job['execution']) {
  return (
    execution.kind === 'found' &&
    !execution.question &&
    (['running', 'preparing', 'starting'].includes(execution.status) ||
      executionInProgress(execution))
  );
}
