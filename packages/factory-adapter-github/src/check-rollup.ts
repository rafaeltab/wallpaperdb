import type { PullObservation } from '@wallpaperdb/factory-capabilities/observe';
import type { SelectedPullRequest } from '@wallpaperdb/github-sdk';

const rollupStates: ReadonlyMap<string, PullObservation['ci']> = new Map([
  ['SUCCESS', 'SUCCESS'],
  ['FAILURE', 'FAILURE'],
  ['ERROR', 'FAILURE'],
  ['PENDING', 'PENDING'],
  ['EXPECTED', 'PENDING'],
]);

type CheckRunState = NonNullable<PullObservation['checkRuns']>[number]['state'];

const checkStates: ReadonlyMap<string, CheckRunState> = new Map([
  ['SUCCESS', 'passed'],
  ['FAILURE', 'failed'],
  ['ERROR', 'failed'],
  ['TIMED_OUT', 'failed'],
  ['CANCELLED', 'failed'],
  ['ACTION_REQUIRED', 'failed'],
  ['STARTUP_FAILURE', 'failed'],
  ['IN_PROGRESS', 'running'],
  ['PENDING', 'running'],
  ['QUEUED', 'queued'],
  ['WAITING', 'queued'],
  ['REQUESTED', 'queued'],
  ['EXPECTED', 'queued'],
  ['SKIPPED', 'skipped'],
  ['NEUTRAL', 'neutral'],
]);

function checkState(value: string | null | undefined): CheckRunState {
  return checkStates.get(value ?? '') ?? 'unknown';
}

/** Check results of the pull request's current head; none when the rollup is for another commit. */
export function headCheckFacts(
  head: string,
  observed: SelectedPullRequest['statusCheckRollup']
): Pick<PullObservation, 'ci' | 'checkRuns'> {
  const rollup = observed?.commit?.oid === head ? observed : undefined;
  return {
    ci: rollupStates.get(rollup?.state ?? '') ?? 'UNKNOWN',
    checkRuns: rollup?.contexts.map((check) =>
      check.__typename === 'CheckRun'
        ? {
            id: check.id,
            name: check.name,
            state: checkState(check.conclusion ?? check.status),
            url: check.detailsUrl,
            head,
            startedAt: check.startedAt,
            completedAt: check.completedAt,
          }
        : {
            id: check.id,
            name: check.context,
            state: checkState(check.state),
            url: check.targetUrl,
            head,
            startedAt: null,
            completedAt: null,
          }
    ),
  };
}
