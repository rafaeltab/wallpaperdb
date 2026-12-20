import type {
  CheckReference,
  GitHubFailure,
  GraphqlErrorDetail,
  Issue,
  PullRequest,
} from '@wallpaperdb/github-sdk';

/** GitHub serves at most this many entries of a list in one answer. */
export const connectionSize = 100;

/**
 * Where the SDK reads a list with each issue and each pull request, in the order it decodes them.
 */
const connections = {
  issue: [
    'assignees',
    'blockedBy',
    'closedByPullRequestsReferences',
    'labels',
    'projectItems',
    'timelineItems',
  ],
  pullRequest: [
    'closingIssuesReferences',
    'labels',
    'reviewRequests',
    'reviews',
    'statusCheckRollup.contexts',
    'timelineItems',
  ],
} as const;

export function withProjectFields(issue: Issue, projectFields: readonly string[] = []): Issue {
  return {
    ...issue,
    projectItems: issue.projectItems.map((item) => ({
      ...item,
      fieldValues: Object.fromEntries(
        projectFields.map((name) => [name, item.fieldValues[name] ?? null])
      ),
    })),
  };
}

export const missingIssueMessage = (number: number) =>
  `Could not resolve to an Issue with the number of ${number}.`;

export const missingPullRequestMessage = (number: number) =>
  `Could not resolve to a PullRequest with the number of ${number}.`;

export const missingCheckMessage = (id: string) =>
  `Could not resolve to a node with the global id of '${id}'`;

export const missingCheckedPullRequestMessage = (number: number) =>
  `Could not resolve to a pull request with the number of '${number}'`;

function positive(number: number, subject: string): number {
  if (Number.isSafeInteger(number) && number > 0) return number;
  throw new RangeError(`${subject} is a positive integer, not ${number}.`);
}

function atLeastOne(numbers: readonly number[], message: string): readonly number[] {
  if (numbers.length === 0) throw new RangeError(message);
  return numbers;
}

/** Rejects what the SDK rejects before it calls GitHub. */
export const issueNumber = (number: number) => positive(number, 'An issue number');

export const pullRequestNumber = (number: number) => positive(number, 'A pull request number');

export const stackNumber = (number: number) => positive(number, 'A stack number');

export const workflowRunId = (id: number) => positive(id, 'A workflow run id');

export function issueNumbers(numbers: readonly number[]): readonly number[] {
  return atLeastOne(numbers, 'Reading issues needs at least one issue number.').map(issueNumber);
}

export function pullRequestNumbers(numbers: readonly number[]): readonly number[] {
  return atLeastOne(numbers, 'Reading pull requests needs at least one pull request number.').map(
    pullRequestNumber
  );
}

export function checkReferences(checks: readonly CheckReference[]): readonly CheckReference[] {
  if (checks.length === 0) {
    throw new RangeError('Reading check requirements needs at least one check.');
  }
  return checks.map(({ id, pullRequest }) => {
    if (id === '') throw new RangeError('A check id is not empty.');
    return { id, pullRequest: pullRequestNumber(pullRequest) };
  });
}

/** The SDK reads an object GitHub names in a `NOT_FOUND` error at this path from the data. */
export function reportsMissing(...path: readonly string[]) {
  return ({ type, path: named }: GraphqlErrorDetail): boolean =>
    type === 'NOT_FOUND' &&
    named?.length === path.length &&
    path.every((field, index) => named[index] === field);
}

/** The SDK reads a check it finds no requirement for from the data, not from its error. */
export function reportsMissingCheck({ type, path }: GraphqlErrorDetail): boolean {
  if (type !== 'NOT_FOUND' || !path || !/^check\d+$/.test(String(path[0]))) return false;
  return path.length === 1 || (path.length === 2 && path[1] === 'isRequired');
}

export interface Wanted {
  readonly issues: readonly number[];
  readonly pullRequests: readonly number[];
}

export function issueAndPullRequestNumbers({
  issues = [],
  pullRequests = [],
}: Partial<Wanted>): Wanted {
  atLeastOne(
    [...issues, ...pullRequests],
    'Reading issues and pull requests needs at least one number.'
  );
  return { issues: issues.map(issueNumber), pullRequests: pullRequests.map(pullRequestNumber) };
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
 * What GitHub charges a query that reads this many issues and pull requests: a point for every
 * hundred requests its connections could need. Each issue and each pull request is read with six
 * connections, and `lists` counts the lists the query pages through.
 */
export function queryCost({
  issues = 0,
  pullRequests = 0,
  lists = 0,
}: {
  readonly issues?: number;
  readonly pullRequests?: number;
  readonly lists?: number;
}): number {
  const needed =
    issues * connections.issue.length + pullRequests * connections.pullRequest.length + lists;
  return Math.max(1, Math.round(needed / 100));
}

/** Lists a read of chosen fields can choose beside those every pull request is read with. */
const selectablePullRequestLists = [...connections.pullRequest, 'latestBaseRefEvents'];

interface SelectedItems {
  readonly count: number;
  readonly fields: readonly string[];
}

const selectedPaths = (paths: readonly string[], fields: readonly string[]) =>
  paths.filter((path) => fields.includes(path.split('.')[0]));

/** What GitHub charges a query that reads only these fields of each item. */
export function selectionCost({
  issues = { count: 0, fields: [] },
  pullRequests,
  lists = 0,
}: {
  readonly issues?: SelectedItems;
  readonly pullRequests: SelectedItems;
  readonly lists?: number;
}): number {
  const needed =
    issues.count * selectedPaths(connections.issue, issues.fields).length +
    pullRequests.count * selectedPaths(selectablePullRequestLists, pullRequests.fields).length +
    lists;
  return Math.max(1, Math.round(needed / 100));
}

/** What the SDK reports for one item when a list among these fields is served incompletely. */
export function incompleteItem(
  kind: keyof typeof connections,
  item: unknown,
  fields: readonly string[]
): GitHubFailure | null {
  return incompleteLists(truncated(item, selectedPaths(connections[kind], fields)));
}

/** What the SDK reports when one of these listed pull requests holds an incomplete chosen list. */
export function incompleteSelection(
  pullRequests: readonly PullRequest[],
  fields: readonly string[],
  list: string
): GitHubFailure | null {
  const chosen = selectedPaths(connections.pullRequest, fields);
  return incompleteLists(
    pullRequests.flatMap((pullRequest, index) =>
      truncated(pullRequest, chosen, `${list}.${index}.`)
    )
  );
}

/** An issue or a pull request of an answer, with the path that leads to it there. */
export type Answered =
  | { readonly issue: Issue | null; readonly path: string }
  | { readonly pullRequest: PullRequest | null; readonly path: string };

/** The list an item holds at a dotted path, or none when an object on the way there is `null`. */
function listAt(item: unknown, path: string): readonly unknown[] {
  const found = path
    .split('.')
    .reduce<unknown>((held, name) => (isRecord(held) ? held[name] : undefined), item);
  return Array.isArray(found) ? found : [];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function truncated(item: unknown, paths: readonly string[], prefix = '') {
  return paths
    .filter((name) => listAt(item, name).length > connectionSize)
    .map((name) => `${prefix}${name}: GitHub holds more entries than it returned`);
}

const incompleteLists = (messages: readonly string[]): GitHubFailure | null =>
  messages.length > 0 ? { kind: 'incomplete-read', message: messages.join('; ') } : null;

/**
 * What the SDK reports when an answer holds an issue or a pull request with a list longer than
 * GitHub serves at once, for the items in the order the answer holds them. `null` when every list
 * is served completely.
 */
export function incompleteReads(answered: readonly Answered[]): GitHubFailure | null {
  const messages = answered.flatMap((item) =>
    'issue' in item
      ? truncated(item.issue, connections.issue, `${item.path}.`)
      : truncated(item.pullRequest, connections.pullRequest, `${item.path}.`)
  );
  return incompleteLists(messages);
}

export interface PullRequestFilter {
  readonly states?: readonly PullRequest['state'][] | null;
  readonly head?: string | null;
  readonly base?: string | null;
}

export function matchingPullRequests(
  pullRequests: readonly PullRequest[],
  { states, head, base }: PullRequestFilter
): readonly PullRequest[] {
  return pullRequests.filter(
    ({ state, headRefName, baseRefName }) =>
      (states?.includes(state) ?? true) &&
      (head == null || headRefName === head) &&
      (base == null || baseRefName === base)
  );
}
