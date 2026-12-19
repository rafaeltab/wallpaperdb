import {
  capturedIssues,
  capturedProject,
  capturedPullRequests,
} from '../../src/capture/operations.js';
import type { GitHubDsl } from '../../src/index.js';

/**
 * Tells the simulated GitHub the story the capture repository tells the real one: whatever a
 * capture holds must exist here too, because an answer is compared with GitHub's field by field.
 */
export function holdWhatTheCaptureReads(tester: GitHubDsl, owner: string): void {
  tester.updateRepository({ visibility: 'PRIVATE', description: 'Holds what the capture reads' });
  tester.setUser(owner, { name: 'The account that owns the capture repository' });
  tester.setLabel('bug', { description: "Something isn't working", isDefault: true });
  tester.setLabel('enhancement', { description: 'New feature or request', isDefault: true });
  const created = {
    parent: tester.createIssue({ title: 'Capture: parent issue', body: 'The parent.' }),
    closedBlocker: tester.createIssue({
      title: 'Capture: closed blocker',
      body: 'A closed blocker.',
      state: 'CLOSED',
    }),
    openBlocker: tester.createIssue({
      title: 'Capture: open blocker',
      body: 'An open blocker.',
      labels: ['bug'],
      assignees: [owner],
    }),
    issue: tester.createIssue({
      title: 'Capture: issue with labels, an assignee, a parent and blockers',
      body: 'The issue the capture reads.',
      labels: ['bug', 'enhancement'],
      assignees: [owner],
    }),
    closedByMerge: tester.createIssue({
      title: 'Capture: issue a merged pull request closes',
      body: 'Mentions #4.',
    }),
  };
  expect(created).toEqual(capturedIssues);
  tester.setIssueParent(created.issue, created.parent);
  tester.addBlockedBy(created.issue, created.closedBlocker);
  tester.addBlockedBy(created.issue, created.openBlocker);
  const pullRequests = openPullRequests(tester, created);
  expect(pullRequests).toEqual(capturedPullRequests);
  fillProject(tester, created, pullRequests.open);
}

/** The items of the capture Project, each with the field values the capture reads. */
function fillProject(
  tester: GitHubDsl,
  issues: Record<keyof typeof capturedIssues, number>,
  pullRequest: number
) {
  tester.updateProject({ title: 'wallpaperdb-github-sdk-captures' });
  const added = [
    issues.parent,
    issues.closedBlocker,
    issues.openBlocker,
    issues.issue,
    pullRequest,
  ];
  expect(added).toEqual(capturedProject.items);
  for (const number of added) tester.addProjectItem(number);
  tester.setProjectFieldValue(issues.parent, 'Status', 'Todo');
  tester.setProjectFieldValue(issues.closedBlocker, 'Status', 'Done');
  tester.setProjectFieldValue(issues.openBlocker, 'Status', 'Todo');
  tester.setProjectFieldValue(issues.issue, 'Status', 'In Progress');
  tester.setProjectFieldValue(issues.issue, 'Priority', 'P1');
  tester.setProjectFieldValue(issues.issue, 'Size', 'M');
  tester.setProjectFieldValue(pullRequest, 'Status', 'In Progress');
  tester.setProjectFieldValue(pullRequest, 'Size', 'S');
  expect(issues.closedBlocker).toBe(capturedProject.archived);
  tester.archiveProjectItem(issues.closedBlocker);
}

/** The pull requests of the capture repository, each brought to the state the capture reads. */
function openPullRequests(tester: GitHubDsl, issues: Record<keyof typeof capturedIssues, number>) {
  const open = tester.createPullRequest({
    headRefName: 'capture/open',
    title: 'Capture: open pull request that closes an issue',
    body: 'Closes #4',
    labels: ['enhancement'],
    closingIssues: [issues.issue],
  });
  tester.addReview(open, { body: 'A review the capture reads.' });
  const draft = tester.createPullRequest({
    headRefName: 'capture/draft',
    baseRefName: 'capture/base-a',
    title: 'Capture: draft pull request whose base changed',
    body: 'Relates to #4.',
    isDraft: true,
    mentionedIssues: [issues.issue],
  });
  tester.updatePullRequest(draft, { baseRefName: 'capture/base-b' });
  tester.forceMoveBranch('capture/base-b', '0deb0b34ee553c269bd6b114bf66fe8cf1777a72');
  const closed = tester.createPullRequest({
    headRefName: 'capture/closed',
    baseRefName: 'capture/doomed',
    title: 'Capture: pull request closed when its base was deleted',
    body: 'Loses its base.',
  });
  tester.deleteBranch('capture/doomed');
  const merged = tester.createPullRequest({
    headRefName: 'capture/merged',
    title: 'Capture: merged pull request',
    body: 'Closes #5',
    closingIssues: [issues.closedByMerge],
  });
  tester.mergePullRequest(merged);
  const checked = tester.createPullRequest({
    headRefName: 'capture/checks',
    title: 'Capture: pull request with check runs and commit statuses',
    body: 'Holds the checks the capture reads.',
  });
  tester.setCommitStatus('capture/checks', 'capture/pending', { state: 'PENDING' });
  tester.setCommitStatus('capture/checks', 'capture/status', {
    description: 'A status the capture reads.',
    targetUrl: 'https://example.com/capture/status',
  });
  return { open, draft, closed, merged, checked, ...openWrittenPullRequests(tester) };
}

/** The pull requests the capture writes to, as the capture's preparation leaves them. */
function openWrittenPullRequests(tester: GitHubDsl) {
  const stackBottom = tester.createPullRequest({
    headRefName: 'capture/stack-a',
    title: 'Capture: bottom of the stack the capture creates',
    body: 'The capture stacks this pull request.',
  });
  const stackSecond = tester.createPullRequest({
    headRefName: 'capture/stack-b',
    baseRefName: 'capture/stack-a',
    title: 'Capture: second pull request of the stack the capture creates',
    body: 'The capture stacks this pull request on the one below it.',
  });
  const stackAdded = tester.createPullRequest({
    headRefName: 'capture/stack-c',
    baseRefName: 'capture/stack-b',
    title: 'Capture: pull request the capture adds to the stack',
    body: 'The capture adds this pull request to the stack.',
  });
  // GitHub answers a change of base before it has worked out again whether the pull request merges.
  const retargeted = tester.createPullRequest({
    headRefName: 'capture/retarget',
    baseRefName: 'capture/base-a',
    title: 'Capture: pull request whose base the capture changes',
    body: 'The capture changes the base of this pull request.',
    labels: ['enhancement'],
    mergeable: 'UNKNOWN',
    mergeStateStatus: 'UNKNOWN',
  });
  return { stackBottom, stackSecond, stackAdded, retargeted };
}
