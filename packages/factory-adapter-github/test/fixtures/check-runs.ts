import type { CheckRun, SelectedPullRequest } from '@wallpaperdb/github-sdk';

type Rollup = NonNullable<SelectedPullRequest['statusCheckRollup']>;
type CompletedCheck = readonly [name: string, conclusion: CheckRun['conclusion']];

/** The checks of a head commit, which can hold several of one name. */
export const completedChecks = (checks: readonly CompletedCheck[]): Rollup => ({
  commit: null,
  state: 'SUCCESS',
  contexts: checks.map(([name, conclusion], index) => ({
    __typename: 'CheckRun',
    completedAt: '2026-12-01T00:00:00Z',
    conclusion,
    detailsUrl: null,
    id: `CR_${index}`,
    name,
    startedAt: '2026-12-01T00:00:00Z',
    status: 'COMPLETED',
  })),
});
