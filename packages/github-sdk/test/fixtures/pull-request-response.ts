import type { PullRequest } from '../../src/index.js';
import { connection } from './issue-response.js';

const hubot = {
  __typename: 'User',
  avatarUrl: 'https://avatars.githubusercontent.com/u/480938?v=4',
  id: 'MDQ6VXNlcjQ4MDkzOA==',
  login: 'hubot',
  resourcePath: '/hubot',
  url: 'https://github.com/hubot',
};

const monalisaActor = {
  __typename: 'User' as const,
  avatarUrl: 'https://avatars.githubusercontent.com/u/583231?v=4',
  id: 'MDQ6VXNlcjU4MzIzMQ==',
  login: 'monalisa',
  resourcePath: '/monalisa',
  url: 'https://github.com/monalisa',
};

export const monalisa = { ...monalisaActor, name: 'Mona Lisa' };

function commit(oid: string) {
  return {
    abbreviatedOid: oid.slice(0, 7),
    commitResourcePath: `/octo-org/demo/commit/${oid}`,
    commitUrl: `https://github.com/octo-org/demo/commit/${oid}`,
    id: `C_${oid.slice(0, 7)}`,
    oid,
  };
}

function ref(name: string, oid: string) {
  return {
    id: `REF_${name}`,
    name,
    prefix: 'refs/heads/',
    target: { __typename: 'Commit', ...commit(oid) },
  };
}

const head = '1111111111111111111111111111111111111111';
const base = '2222222222222222222222222222222222222222';
const rewrittenBase = '3333333333333333333333333333333333333333';
const merge = '4444444444444444444444444444444444444444';

/** What the SDK reports for `pullRequestNode(pullRequest)`: a merged pull request of `octo-org/demo`. */
export const pullRequest: PullRequest = {
  activeLockReason: null,
  additions: 120,
  author: hubot,
  authorAssociation: 'MEMBER',
  baseRef: ref('main', merge),
  baseRefName: 'main',
  baseRefOid: rewrittenBase,
  body: 'Closes #42 by moving the reads onto the **SDK**.',
  bodyHTML: '<p dir="auto">Closes #42 by moving the reads onto the <strong>SDK</strong>.</p>',
  bodyText: 'Closes #42 by moving the reads onto the SDK.',
  canBeRebased: false,
  changedFiles: 4,
  checksResourcePath: '/octo-org/demo/pull/45/checks',
  checksUrl: 'https://github.com/octo-org/demo/pull/45/checks',
  closed: true,
  closedAt: '2026-01-04T00:00:00Z',
  closingIssuesReferences: [
    {
      __typename: 'Issue',
      id: 'I_kwDOA2',
      number: 42,
      state: 'CLOSED',
      title: 'Use the SDK',
      url: 'https://github.com/octo-org/demo/issues/42',
    },
  ],
  createdAt: '2026-01-02T00:00:00Z',
  createdViaEmail: false,
  deletions: 30,
  fullDatabaseId: '5779169908',
  headRef: null,
  headRefName: 'use-the-sdk',
  headRefOid: head,
  id: 'PR_kwDOA9',
  includesCreatedEdit: true,
  isArchived: false,
  isCrossRepository: false,
  isDraft: false,
  isInMergeQueue: false,
  isMergeQueueEnabled: false,
  isReadByViewer: true,
  labels: [
    {
      color: 'a2eeef',
      createdAt: '2025-12-01T00:00:00Z',
      description: 'New feature or request',
      id: 'LA_kwDOA2',
      isDefault: true,
      name: 'enhancement',
      resourcePath: '/octo-org/demo/labels/enhancement',
      updatedAt: '2025-12-01T00:00:00Z',
      url: 'https://github.com/octo-org/demo/labels/enhancement',
    },
  ],
  lastEditedAt: '2026-01-02T06:00:00Z',
  locked: false,
  maintainerCanModify: false,
  mergeCommit: commit(merge),
  mergeStateStatus: 'UNKNOWN',
  mergeable: 'UNKNOWN',
  merged: true,
  mergedAt: '2026-01-04T00:00:00Z',
  mergedBy: monalisaActor,
  number: 45,
  permalink: 'https://github.com/octo-org/demo/pull/45',
  publishedAt: '2026-01-02T00:00:00Z',
  resourcePath: '/octo-org/demo/pull/45',
  revertResourcePath: '/octo-org/demo/pull/45/revert',
  revertUrl: 'https://github.com/octo-org/demo/pull/45/revert',
  reviewDecision: 'APPROVED',
  reviewRequests: [
    { asCodeOwner: false, databaseId: 771, id: 'RR_kwDOA1', requestedReviewer: monalisa },
  ],
  reviews: [
    {
      author: monalisa,
      authorAssociation: 'MEMBER',
      authorCanPushToRepository: true,
      body: 'Reads well.',
      bodyHTML: '<p dir="auto">Reads well.</p>',
      bodyText: 'Reads well.',
      commit: commit(head),
      copilotCodeReviewEffort: null,
      createdAt: '2026-01-03T00:00:00Z',
      createdViaEmail: false,
      fullDatabaseId: '6302699940',
      id: 'PRR_kwDOA1',
      includesCreatedEdit: false,
      isCopilotCodeReview: false,
      isMinimized: false,
      lastEditedAt: null,
      minimizedReason: null,
      publishedAt: '2026-01-03T00:00:00Z',
      resourcePath: '/octo-org/demo/pull/45#pullrequestreview-6302699940',
      state: 'APPROVED',
      submittedAt: '2026-01-03T00:00:00Z',
      updatedAt: '2026-01-03T00:00:00Z',
      url: 'https://github.com/octo-org/demo/pull/45#pullrequestreview-6302699940',
      viewerCanDelete: false,
      viewerCanMinimize: true,
      viewerCanReact: true,
      viewerCanUnminimize: true,
      viewerCanUpdate: false,
      viewerCannotUpdateReasons: [],
      viewerDidAuthor: false,
    },
  ],
  state: 'MERGED',
  statusCheckRollup: {
    commit: commit(head),
    contexts: [
      {
        __typename: 'CheckRun',
        completedAt: '2026-01-03T00:06:27Z',
        conclusion: 'SUCCESS',
        databaseId: 150329473093,
        detailsUrl: 'https://github.com/octo-org/demo/actions/runs/48883068884/job/150329473093',
        externalId: '3f0a937f-3844-528d-be38-4a30336266b2',
        id: 'CR_kwDOA1',
        name: 'Build, Lint, and Test',
        permalink: 'https://github.com/octo-org/demo/actions/runs/48883068884/job/150329473093',
        resourcePath: '/octo-org/demo/runs/150329473093',
        startedAt: '2026-01-03T00:00:01Z',
        status: 'COMPLETED',
        summary: null,
        text: null,
        title: null,
        url: 'https://github.com/octo-org/demo/runs/150329473093',
      },
      {
        __typename: 'CheckRun',
        completedAt: null,
        conclusion: null,
        databaseId: 150333432609,
        detailsUrl: 'https://coverage.example/octo-org/demo/pull/45',
        externalId: null,
        id: 'CR_kwDOA2',
        name: 'coverage/patch',
        permalink: 'https://github.com/octo-org/demo/runs/150333432609',
        resourcePath: '/octo-org/demo/runs/150333432609',
        startedAt: null,
        status: 'QUEUED',
        summary: 'Waiting for the coverage report.',
        text: '## Coverage\n\nNot reported yet.',
        title: 'Coverage is pending',
        url: 'https://github.com/octo-org/demo/runs/150333432609',
      },
      {
        __typename: 'StatusContext',
        avatarUrl: 'https://avatars.githubusercontent.com/oa/1157143?s=40&v=4',
        context: 'ci/deploy',
        createdAt: '2026-01-03T00:07:00Z',
        description: 'Deployed the preview.',
        id: 'SC_kwDOA1',
        state: 'SUCCESS',
        targetUrl: 'https://deploy.example/octo-org/demo/45',
        updatedAt: '2026-01-03T00:07:30Z',
      },
      {
        __typename: 'StatusContext',
        avatarUrl: null,
        context: 'ci/license',
        createdAt: '2026-01-03T00:08:00Z',
        description: null,
        id: 'SC_kwDOA2',
        state: 'EXPECTED',
        targetUrl: null,
        updatedAt: '2026-01-03T00:08:00Z',
      },
    ],
    id: 'SCR_kwDOA1',
    state: 'PENDING',
  },
  timelineItems: [
    {
      __typename: 'BaseRefChangedEvent',
      actor: hubot,
      createdAt: '2026-01-02T01:00:00Z',
      currentRefName: 'main',
      databaseId: 39045649810,
      id: 'BRCE_lADOA1',
      previousRefName: 'release',
    },
    {
      __typename: 'BaseRefForcePushedEvent',
      actor: hubot,
      afterCommit: commit(rewrittenBase),
      beforeCommit: commit(base),
      createdAt: '2026-01-02T02:00:00Z',
      id: 'BRFPE_lADOA1',
      ref: ref('main', merge),
    },
    {
      __typename: 'BaseRefDeletedEvent',
      actor: null,
      baseRefName: 'release',
      createdAt: '2026-01-02T03:00:00Z',
      id: 'BRDE_lADOA1',
    },
  ],
  title: 'Use the SDK for issue reads',
  titleHTML: 'Use the SDK for issue reads',
  totalCommentsCount: 2,
  updatedAt: '2026-01-04T00:00:00Z',
  url: 'https://github.com/octo-org/demo/pull/45',
  viewerCanApplySuggestion: false,
  viewerCanAssign: true,
  viewerCanClose: false,
  viewerCanDeleteHeadRef: false,
  viewerCanDisableAgentMerge: false,
  viewerCanDisableAutoMerge: false,
  viewerCanEditFiles: false,
  viewerCanEnableAgentMerge: false,
  viewerCanEnableAutoMerge: false,
  viewerCanLabel: true,
  viewerCanMergeAsAdmin: false,
  viewerCanReact: true,
  viewerCanReopen: false,
  viewerCanSeeAgentMerge: null,
  viewerCanSubscribe: true,
  viewerCanUpdate: true,
  viewerCanUpdateBranch: false,
  viewerCannotUpdateReasons: [],
  viewerDidAuthor: false,
  viewerMergeBodyText: 'Use the SDK for issue reads',
  viewerMergeHeadlineText: 'Merge pull request #45 from octo-org/use-the-sdk',
  viewerSubscription: 'SUBSCRIBED',
};

export const pullRequestConnections = [
  'closingIssuesReferences',
  'labels',
  'reviewRequests',
  'reviews',
  'timelineItems',
] as const;

export type PullRequestConnection = (typeof pullRequestConnections)[number];

/** A review request as GitHub answers it for a reviewer it answered as `requestedReviewer`. */
export function reviewRequestNode(requestedReviewer: unknown) {
  return { asCodeOwner: false, databaseId: 771, id: 'RR_kwDOA1', requestedReviewer };
}

/** The rollup GitHub answers for a commit with these check runs and status contexts. */
export function rollupNode(contexts: readonly unknown[], hasNextPage = false) {
  return { ...pullRequest.statusCheckRollup, contexts: connection(contexts, hasNextPage) };
}

/**
 * The node GitHub answers for a pull request. `reviewRequests` replaces the pull request's review
 * requests with nodes as GitHub answers them, and `truncated` names a connection that has a
 * further page.
 */
export function pullRequestNode(
  value: PullRequest,
  {
    reviewRequests,
    truncated,
  }: { reviewRequests?: readonly unknown[]; truncated?: PullRequestConnection } = {}
) {
  const nodes = { ...value, reviewRequests: reviewRequests ?? value.reviewRequests };
  return {
    ...value,
    ...Object.fromEntries(
      pullRequestConnections.map((name) => [name, connection(nodes[name], name === truncated)])
    ),
    statusCheckRollup: value.statusCheckRollup && rollupNode(value.statusCheckRollup.contexts),
  };
}

export function pullRequestResponse(node: unknown) {
  return { data: { repository: { pullRequest: node }, rateLimit: { cost: 1 } } };
}
