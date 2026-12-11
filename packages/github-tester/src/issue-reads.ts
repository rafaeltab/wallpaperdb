import type { GitHubFailure, Issue } from '@wallpaperdb/github-sdk';

/** GitHub serves at most this many entries of a list in one answer. */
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

export function issueNumbers(numbers: readonly number[]): readonly number[] {
  if (numbers.length === 0) throw new RangeError('Reading issues needs at least one issue number.');
  return numbers.map(issueNumber);
}

export interface PageBounds {
  readonly pageSize: number;
  readonly limit: number;
}

export function pageBounds(
  pageSize = connectionSize,
  limit = Number.POSITIVE_INFINITY
): PageBounds {
  if (!(Number.isInteger(pageSize) && pageSize >= 1 && pageSize <= connectionSize)) {
    throw new RangeError(`A page holds between 1 and ${connectionSize} entries, not ${pageSize}.`);
  }
  if (!(limit === Number.POSITIVE_INFINITY || (Number.isInteger(limit) && limit >= 1))) {
    throw new RangeError(`A limit is a positive integer, not ${limit}.`);
  }
  return { pageSize, limit };
}

/**
 * What GitHub charges a query that reads this many issues: a point for every hundred requests its
 * connections could need, where each issue is read with six connections.
 */
export function issueQueryCost(issues: number, otherConnections = 0): number {
  return Math.max(1, Math.round((issues * connections.length + otherConnections) / 100));
}

/**
 * What the SDK reports for an issue with a list longer than GitHub serves at once, where `path`
 * leads to the issue in the answer. `null` when every list is served completely.
 */
export function incompleteRead(issue: Issue, path: string): GitHubFailure | null {
  return incompleteReads([{ issue, path }]);
}

/** As `incompleteRead`, for every issue of one answer in the order the answer holds them. */
export function incompleteReads(
  answered: readonly { readonly issue: Issue | null; readonly path: string }[]
): GitHubFailure | null {
  const truncated = answered.flatMap(({ issue, path }) =>
    connections
      .filter((name) => issue !== null && issue[name].length > connectionSize)
      .map((name) => `${path}.${name}: GitHub holds more entries than it returned`)
  );
  return truncated.length > 0 ? { kind: 'incomplete-read', message: truncated.join('; ') } : null;
}
