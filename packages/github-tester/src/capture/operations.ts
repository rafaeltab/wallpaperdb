import type { GitHub, GitHubFailure, GitHubResult } from '@wallpaperdb/github-sdk';
import type { CapturedOperation } from './contract.js';

export type CapturedCall = (github: GitHub) => Promise<GitHubResult<unknown>>;

/**
 * What the capture repository holds for the capture to read, by issue number. The issue has two
 * labels, an assignee, a parent and two blocked-by dependencies, one closed and one open. It is
 * referred to by the issue the merged pull request closed and by two pull requests.
 */
export const capturedIssues = {
  parent: 1,
  closedBlocker: 2,
  openBlocker: 3,
  issue: 4,
  closedByMerge: 5,
} as const;

/**
 * The pull requests the capture repository holds, by number. The open one closes the issue and has
 * a label and a review. The draft one refers to the issue, changed its base, and had that base
 * force-pushed. The closed one lost its base branch. The merged one closed an issue. The checked
 * one has two commit statuses on its head commit, one pending and one successful. The three stack
 * ones are each based on the branch of the one before, the bottom one on `main`: the capture
 * stacks the first two and adds the third. The retargeted one has a label and is the one whose
 * base the capture changes.
 */
export const capturedPullRequests = {
  open: 6,
  draft: 7,
  closed: 8,
  merged: 9,
  checked: 10,
  stackBottom: 11,
  stackSecond: 12,
  stackAdded: 13,
  retargeted: 14,
} as const;

/** The branches the capture moves the retargeted pull request between. */
export const capturedBases = { before: 'capture/base-a', after: 'capture/base-b' } as const;

/** The branch each pull request the capture writes to is opened from. */
export const writtenHeads: Readonly<Record<number, string>> = {
  [capturedPullRequests.stackBottom]: 'capture/stack-a',
  [capturedPullRequests.stackSecond]: 'capture/stack-b',
  [capturedPullRequests.stackAdded]: 'capture/stack-c',
  [capturedPullRequests.retargeted]: 'capture/retarget',
};

/** The pull requests the capture stacks, from the bottom of the stack to its top. */
export const stackedPullRequests = [
  capturedPullRequests.stackBottom,
  capturedPullRequests.stackSecond,
  capturedPullRequests.stackAdded,
] as const;

/**
 * The capture Project: number 2 of the account that owns the capture repository. Its items are
 * the issues and the pull request named here, in this order. The issue has a status, a priority
 * and a size, and the archived item is the one of the closed blocker.
 */
export const capturedProject = {
  number: 2,
  items: [
    capturedIssues.parent,
    capturedIssues.closedBlocker,
    capturedIssues.openBlocker,
    capturedIssues.issue,
    capturedPullRequests.open,
  ],
  archived: capturedIssues.closedBlocker,
} as const;

/** A number no issue or pull request of the capture repository will reach. */
export const missingIssue = 999_999;

/** An id no check run or status context has. */
export const missingCheck = 'SC_missing';

/** An id no workflow run of the capture repository has. */
export const missingWorkflowRun = 999_999;

/**
 * The failure the capture is of, for each operation whose captured call GitHub does not answer
 * with a value. GitHub Actions starts no workflow run in the capture repository, so the jobs are
 * asked of a run GitHub does not have.
 */
export const capturedFailures: Partial<Record<CapturedOperation, GitHubFailure['kind']>> = {
  readWorkflowRunJobs: 'not-found',
};

/**
 * Asks whether each status of the checked pull request is required of it, and the same of a check
 * GitHub does not have and of a pull request GitHub does not have. GitHub gives a status a new id
 * whenever it is set, so the ids are read first.
 */
async function readCapturedCheckRequirements(github: GitHub) {
  const { checked } = capturedPullRequests;
  const read = await github.readPullRequest(checked);
  if (!read.ok) return read;
  const statuses = read.value.statusCheckRollup?.contexts ?? [];
  return github.readCheckRequirements([
    ...statuses.map(({ id }) => ({ id, pullRequest: checked })),
    { id: missingCheck, pullRequest: checked },
    ...statuses.slice(0, 1).map(({ id }) => ({ id, pullRequest: missingIssue })),
  ]);
}

/** GitHub numbers the stack when the capture creates it, so the number is read first. */
async function addToCapturedStack(github: GitHub) {
  const read = await github.readPullRequestStacks(capturedPullRequests.stackBottom);
  if (!read.ok) return read;
  const [stack] = read.value;
  return github.addPullRequestsToStack(stack.number, [capturedPullRequests.stackAdded]);
}

/**
 * The call the capture makes for each SDK operation, in the order they run. A write leaves what
 * the calls after it find: the stack is created, then read, then added to. An operation the SDK
 * gains must be added here before the package compiles.
 */
export const capturedCalls: Readonly<Record<CapturedOperation, CapturedCall>> = {
  readRepository: (github) => github.readRepository(),
  readRateLimit: (github) => github.readRateLimit(),
  readIssue: (github) => github.readIssue(capturedIssues.issue, { projectFields: ['Status'] }),
  readIssues: (github) =>
    github.readIssues([capturedIssues.issue, capturedIssues.closedBlocker, missingIssue]),
  // Pages smaller than the lists, so that the capture holds how GitHub continues one.
  listIssues: (github) => github.listIssues({ pageSize: 2 }),
  readIssueBlockedBy: (github) => github.readIssueBlockedBy(capturedIssues.issue, { pageSize: 1 }),
  readPullRequest: (github) => github.readPullRequest(capturedPullRequests.draft),
  readPullRequests: (github) =>
    github.readPullRequests([
      capturedPullRequests.open,
      capturedPullRequests.closed,
      capturedPullRequests.merged,
      missingIssue,
    ]),
  listPullRequests: (github) =>
    github.listPullRequests({ base: 'main', states: ['OPEN', 'MERGED'], pageSize: 1 }),
  readIssuesAndPullRequests: (github) =>
    github.readIssuesAndPullRequests({
      issues: [capturedIssues.issue, capturedPullRequests.open],
      pullRequests: [capturedPullRequests.open, capturedIssues.issue],
    }),
  compareCommits: (github) => github.compareCommits('main', 'capture/open'),
  readBranchRef: (github) => github.readBranchRef('main'),
  readCheckRequirements: readCapturedCheckRequirements,
  listWorkflowRuns: (github) => github.listWorkflowRuns({ pageSize: 1 }),
  readWorkflowRunJobs: (github) => github.readWorkflowRunJobs(missingWorkflowRun, { pageSize: 1 }),
  readProject: (github) => github.readProject(),
  // A filter every item matches and pages smaller than the list, archived items included.
  listProjectItems: (github) =>
    github.listProjectItems({
      query: 'updated:>=2026-01-01',
      archivedStates: ['ARCHIVED', 'NOT_ARCHIVED'],
      pageSize: 2,
    }),
  changePullRequestBase: (github) =>
    github.changePullRequestBase(capturedPullRequests.retargeted, capturedBases.after),
  createStack: (github) =>
    github.createStack([capturedPullRequests.stackBottom, capturedPullRequests.stackSecond]),
  readPullRequestStacks: (github) => github.readPullRequestStacks(capturedPullRequests.stackSecond),
  addPullRequestsToStack: addToCapturedStack,
};
