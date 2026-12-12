import type { Commit, PullRequest, Ref } from '@wallpaperdb/github-sdk';

export const octocat = {
  __typename: 'User',
  avatarUrl: 'https://avatars.githubusercontent.com/octocat',
  id: 'U_octocat',
  login: 'octocat',
  resourcePath: '/octocat',
  url: 'https://github.com/octocat',
};

/** The commit `main` points at in a tester that was just started. */
export const mainTip = '0000000000000000000000000000000000000001';
export const headTip = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';

export function commit(oid: string): Commit {
  return {
    abbreviatedOid: oid.slice(0, 7),
    commitResourcePath: `/octocat/demo/commit/${oid}`,
    commitUrl: `https://github.com/octocat/demo/commit/${oid}`,
    id: `C_${oid}`,
    oid,
  };
}

export function branch(name: string, tip: string): Ref {
  return {
    id: `REF_${name}`,
    name,
    prefix: 'refs/heads/',
    target: { __typename: 'Commit', ...commit(tip) },
  };
}

/**
 * What a consumer reads after
 * `createPullRequest({ headRefName: 'use-the-sdk', headRefOid: headTip, title: 'Use the SDK' })` as
 * the first DSL call on a tester started for `octocat/demo`.
 */
export const newPullRequest: PullRequest = {
  activeLockReason: null,
  additions: 0,
  author: octocat,
  authorAssociation: 'OWNER',
  baseRef: branch('main', mainTip),
  baseRefName: 'main',
  baseRefOid: mainTip,
  body: '',
  bodyHTML: '',
  bodyText: '',
  canBeRebased: false,
  changedFiles: 0,
  checksResourcePath: '/octocat/demo/pull/1/checks',
  checksUrl: 'https://github.com/octocat/demo/pull/1/checks',
  closed: false,
  closedAt: null,
  closingIssuesReferences: [],
  createdAt: '2026-01-01T00:00:00Z',
  createdViaEmail: false,
  deletions: 0,
  fullDatabaseId: '1001',
  headRef: branch('use-the-sdk', headTip),
  headRefName: 'use-the-sdk',
  headRefOid: headTip,
  id: 'PR_1',
  includesCreatedEdit: false,
  isArchived: false,
  isCrossRepository: false,
  isDraft: false,
  isInMergeQueue: false,
  isMergeQueueEnabled: false,
  isReadByViewer: true,
  labels: [],
  lastEditedAt: null,
  locked: false,
  maintainerCanModify: false,
  mergeCommit: null,
  mergeStateStatus: 'CLEAN',
  mergeable: 'MERGEABLE',
  merged: false,
  mergedAt: null,
  mergedBy: null,
  number: 1,
  permalink: 'https://github.com/octocat/demo/pull/1',
  publishedAt: '2026-01-01T00:00:00Z',
  resourcePath: '/octocat/demo/pull/1',
  revertResourcePath: '/octocat/demo/pull/1/revert',
  revertUrl: 'https://github.com/octocat/demo/pull/1/revert',
  reviewDecision: null,
  reviewRequests: [],
  reviews: [],
  state: 'OPEN',
  statusCheckRollup: null,
  timelineItems: [],
  title: 'Use the SDK',
  titleHTML: 'Use the SDK',
  totalCommentsCount: 0,
  updatedAt: '2026-01-01T00:00:00Z',
  url: 'https://github.com/octocat/demo/pull/1',
  viewerCanApplySuggestion: true,
  viewerCanAssign: true,
  viewerCanClose: true,
  viewerCanDeleteHeadRef: false,
  viewerCanDisableAgentMerge: false,
  viewerCanDisableAutoMerge: false,
  viewerCanEditFiles: true,
  viewerCanEnableAgentMerge: false,
  viewerCanEnableAutoMerge: false,
  viewerCanLabel: true,
  viewerCanMergeAsAdmin: false,
  viewerCanReact: true,
  viewerCanReopen: false,
  viewerCanSeeAgentMerge: true,
  viewerCanSubscribe: true,
  viewerCanUpdate: true,
  viewerCanUpdateBranch: false,
  viewerCannotUpdateReasons: [],
  viewerDidAuthor: true,
  viewerMergeBodyText: 'Use the SDK',
  viewerMergeHeadlineText: 'Merge pull request #1 from octocat/use-the-sdk',
  viewerSubscription: 'SUBSCRIBED',
};
