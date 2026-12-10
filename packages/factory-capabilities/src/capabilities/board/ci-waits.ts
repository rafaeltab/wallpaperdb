import type { Delivery, Status } from '../job/index.js';
import type { ScheduleSnapshot } from '../observe/index.js';
import type { FactoryActivity } from './contract/model.js';
import { timestamp } from './values.js';
import * as messages from './messages.js';

type Job = Extract<Status, { kind: 'job' }>;

export function managedCIWaits(input: ScheduleSnapshot): FactoryActivity['items'][number][] {
  return input.jobs.flatMap((job) => {
    if (job.kind !== 'job' || !hasCurrentAdmission(input, job)) return [];
    const comparison = managedWaitComparison(job.delivery);
    if (!comparison) return [];
    const { delivery, pull, commit } = comparison;
    return [
      {
        id: `ci-wait:${job.intent.id}:${job.stageIndex ?? 'unknown'}:${commit}`,
        category: 'waiting-for-ci' as const,
        lifecycle: 'current' as const,
        issue: job.intent.issue,
        pullRequest: Number(pull.url.split('/').at(-1)),
        startedAt: timestamp(delivery.waitStartedAt),
        reason:
          delivery.stage === 'ci'
            ? messages.observingManagedPullComparison
            : messages.managedGitHubWaitWatchdog,
      },
    ];
  });
}

function hasCurrentAdmission(input: ScheduleSnapshot, job: Job) {
  const control = input.localWork.find((work) => work.intent?.id === job.intent.id)?.control;
  return (
    input.state.admissions.some((admission) => admission.issue === job.intent.issue) &&
    !control?.cancelled &&
    !control?.released &&
    !control?.retirement
  );
}

function managedWaitComparison(delivery: Delivery | undefined) {
  if (!delivery || delivery.ready || delivery.landed) return;
  if (
    !['waiting-for-ci', 'waiting-for-github', 'continuation-pending'].includes(
      delivery.activity ?? ''
    )
  )
    return;
  const pull = delivery.pr;
  if (pull?.kind !== 'found') return;
  const commit = delivery.waitCommit ?? delivery.commit;
  if (pull.commit !== commit) return;
  return { delivery, pull, commit };
}
