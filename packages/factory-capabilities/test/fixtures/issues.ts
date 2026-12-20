import { Effect } from 'effect';

/** A controlled `Issues` adapter whose fresh admission check admits. */
export const admitted = {
  checkAdmission: () => Effect.succeed({ kind: 'admitted' as const }),
};

/** {@link admitted}, with no pull request for any intent. */
export const admittedWithoutPullRequest = {
  ...admitted,
  pullRequest: () => Effect.succeed({ kind: 'absent' as const }),
};
