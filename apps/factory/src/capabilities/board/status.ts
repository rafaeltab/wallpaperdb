import type { Attention, Job, Maintenance, PullRequest, StatusCode } from './model.js';
const stageStatus: Record<Job['stage'], StatusCode> = {
  implementation: 'implementing',
  review: 'reviewing-code',
  publication: 'publishing',
  ci: 'ci-running',
  babysitting: 'babysitting',
  unknown: 'unknown',
};
export function factoryStatus(
  jobs: readonly Job[],
  maintenance: readonly Maintenance[],
  question: boolean,
  pr?: PullRequest,
  mergeability?: Mergeability,
  head = pr?.metadata.state === 'known' ? pr.metadata.value.comparison.headOid : undefined
): StatusCode | undefined {
  return ownershipStatus(jobs, maintenance, question) ?? workerStatus(jobs, pr, mergeability, head);
}

type Mergeability = 'clean' | 'conflicting' | 'pending' | 'unknown';

function ownershipStatus(
  jobs: readonly Job[],
  maintenance: readonly Maintenance[],
  question: boolean
): StatusCode | undefined {
  if (
    maintenance.some((m) => m.phase === 'manual-recovery') ||
    jobs.some((j) => j.activity === 'manual-recovery')
  )
    return 'manual-recovery';
  if (question || jobs.some((j) => !j.cancelled && j.question)) return 'awaiting-answer';
  if (jobs.some((j) => j.cancelled)) return 'cancelled';
  if (maintenance.some((m) => m.phase === 'unknown')) return 'unknown';
  if (maintenance.length) return 'restacking';
  if (jobs.some((j) => j.activity === 'observation-unavailable')) return 'unknown';
  if (jobs.some((j) => j.activity === 'provider-limited')) return 'provider-limited';
  if (jobs.some((j) => j.activity === 'continuation-pending' || j.activity === 'resume-pending'))
    return 'continuation-pending';
  return undefined;
}

function workerStatus(
  jobs: readonly Job[],
  pr: PullRequest | undefined,
  mergeability: Mergeability | undefined,
  head: string | undefined
): StatusCode | undefined {
  if (
    jobs.some(
      (j) =>
        j.execution.state === 'known' &&
        ['running', 'waiting'].includes(j.execution.value.state) &&
        (j.activity === 'manual-continuation' || j.stage === 'ci')
    )
  )
    return 'worker-active';
  if (
    jobs.some(
      (j) =>
        j.execution.state === 'known' &&
        ['finished', 'interrupted'].includes(j.execution.value.state)
    )
  ) {
    return stoppedWorkerStatus(jobs, pr, mergeability, head);
  }
  if (jobs.some((j) => j.execution.state === 'unknown')) return 'launching';
  if (jobs.some((j) => j.activity === 'repairing')) return 'repairing-ci';
  return jobs[0] ? stageStatus[jobs[0].stage] : undefined;
}

function stoppedWorkerStatus(
  jobs: readonly Job[],
  pr: PullRequest | undefined,
  mergeability: Mergeability | undefined,
  head: string | undefined
): StatusCode {
  if (providerStatus(pr, mergeability, head) === 'conflict') return 'conflict';
  const manualContinuation = jobs.some((job) => job.activity === 'manual-continuation');
  if ((jobs[0]?.stage === 'ci' || manualContinuation) && currentCheckState(pr, head) === 'pending')
    return 'ci-running';
  return manualContinuation ? 'awaiting-verification' : 'completion-unverified';
}

export function providerStatus(
  pr: PullRequest | undefined,
  mergeability?: Mergeability,
  head = pr?.metadata.state === 'known' ? pr.metadata.value.comparison.headOid : undefined,
  preferCurrentCi = false
): StatusCode | undefined {
  if (!pr) return undefined;
  const readiness = currentPullStatus(pr, mergeability, head);
  if (readiness) return readiness;
  const ci = currentCheckState(pr, head);
  if (ci === 'failed') return 'ci-failed';
  if (preferCurrentCi && ci === 'pending') return 'ci-running';
  if (currentReviewRequired(pr, head)) return 'needs-review';
  return ci === 'pending' ? 'ci-running' : undefined;
}

function currentPullStatus(
  pr: PullRequest,
  mergeability: Mergeability | undefined,
  head: string | undefined
): StatusCode | undefined {
  if (pr.readiness.state === 'landed' && pr.readiness.comparison.headOid === head) return 'landed';
  if ((mergeability ?? currentObservedMergeability(pr, head)) === 'conflicting') return 'conflict';
  if (pr.readiness.state === 'ready' && pr.readiness.comparison.headOid === head) return 'ready';
  return undefined;
}

function currentObservedMergeability(pr: PullRequest, head: string | undefined) {
  return pr.metadata.state === 'known' && pr.metadata.value.comparison.headOid === head
    ? pr.metadata.value.mergeability
    : undefined;
}

function currentCheckState(pr: PullRequest | undefined, head: string | undefined) {
  return pr?.metadata.state === 'known' &&
    pr.checks.state === 'known' &&
    pr.checks.value.comparison.headOid === head
    ? pr.checks.value.state
    : undefined;
}

function currentReviewRequired(pr: PullRequest, head: string | undefined) {
  return (
    pr.reviews.state === 'known' &&
    pr.reviews.value.state === 'required' &&
    pr.metadata.state === 'known' &&
    pr.reviews.value.comparison.headOid === head &&
    !pr.metadata.value.draft
  );
}

/** Managed work is the factory's to continue; anything else waits for a person. */
export function attention(code: StatusCode, managed = false): Attention {
  switch (code) {
    case 'conflict':
      return {
        state: 'required',
        sourceIds: ['source:github'],
        reasons: [
          {
            code: 'conflict',
            message: 'Resolve the merge conflict or plan a rebase.',
            actionIds: [],
          },
        ],
      };
    case 'ci-failed':
      return managed
        ? { state: 'none', sourceIds: ['source:factory', 'source:github'] }
        : {
            state: 'required',
            sourceIds: ['source:github'],
            reasons: [
              {
                code: 'ci-failed',
                message: 'CI failed on a pull request the factory does not manage.',
                actionIds: [],
              },
            ],
          };
    case 'manual-recovery':
      return {
        state: 'required',
        sourceIds: ['source:factory'],
        reasons: [
          {
            code: 'manual-recovery',
            message: 'Operator reconciliation is required.',
            actionIds: [],
          },
        ],
      };
    case 'awaiting-answer':
      return {
        state: 'required',
        sourceIds: ['source:factory'],
        reasons: [
          { code: 'awaiting-answer', message: 'Answer in the owning T3 thread.', actionIds: [] },
        ],
      };
    case 'needs-review':
      return {
        state: 'required',
        sourceIds: ['source:github'],
        reasons: [{ code: 'needs-review', message: 'Human review is required.', actionIds: [] }],
      };
    case 'unknown':
    case 'completion-unverified':
    case 'awaiting-verification':
    case 'launching':
      return {
        state: 'unknown',
        sourceIds: ['source:factory', 'source:github'],
        reasons: [{ code: 'unknown-authority', message: 'The next actor cannot be established.' }],
      };
    default:
      return { state: 'none', sourceIds: ['source:factory', 'source:github'] };
  }
}
