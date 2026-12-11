import type { GitHubFailure, Issue } from '@wallpaperdb/github-sdk';

/** GitHub serves at most this many entries of a list an issue is read with. */
export const connectionSize = 100;

const connections = [
  'assignees',
  'blockedBy',
  'closedByPullRequestsReferences',
  'labels',
  'projectItems',
  'timelineItems',
] as const;

export const missingIssueMessage = (number: number) =>
  `Could not resolve to an Issue with the number of ${number}.`;

/** Rejects what the SDK rejects before it calls GitHub. */
export function issueNumber(number: number): number {
  if (Number.isSafeInteger(number) && number > 0) return number;
  throw new RangeError(`An issue number is a positive integer, not ${number}.`);
}

/**
 * What the SDK reports for an issue with a list longer than GitHub serves at once, where `path`
 * leads to the issue in the answer. `null` when every list is served completely.
 */
export function incompleteRead(issue: Issue, path: string): GitHubFailure | null {
  const truncated = connections.filter((name) => issue[name].length > connectionSize);
  if (truncated.length === 0) return null;
  const message = truncated
    .map((name) => `${path}.${name}: GitHub holds more entries than it returned`)
    .join('; ');
  return { kind: 'incomplete-read', message };
}
