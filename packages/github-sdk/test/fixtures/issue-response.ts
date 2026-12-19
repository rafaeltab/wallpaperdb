import type { Issue } from '../../src/index.js';

const hubot = {
  __typename: 'User',
  avatarUrl: 'https://avatars.githubusercontent.com/u/480938?v=4',
  id: 'MDQ6VXNlcjQ4MDkzOA==',
  login: 'hubot',
  resourcePath: '/hubot',
  url: 'https://github.com/hubot',
};

/** What the SDK reports for `issueNode(issue)`: an issue of `octo-org/demo` read without Project fields. */
export const issue: Issue = {
  activeLockReason: null,
  assignees: [{ ...hubot, name: 'Hubot' }],
  author: hubot,
  authorAssociation: 'MEMBER',
  blockedBy: [
    {
      __typename: 'Issue',
      id: 'I_kwDOA1',
      number: 40,
      state: 'CLOSED',
      title: 'Build the SDK',
      url: 'https://github.com/octo-org/demo/issues/40',
    },
  ],
  body: 'Move the reads onto the **SDK**.',
  bodyHTML: '<p dir="auto">Move the reads onto the <strong>SDK</strong>.</p>',
  bodyResourcePath: '/octo-org/demo/issues/42#issue-6944067904',
  bodyText: 'Move the reads onto the SDK.',
  bodyUrl: 'https://github.com/octo-org/demo/issues/42#issue-6944067904',
  closed: false,
  closedAt: null,
  closedByPullRequestsReferences: [
    {
      __typename: 'PullRequest',
      id: 'PR_kwDOA9',
      number: 45,
      state: 'MERGED',
      title: 'Read issues through the SDK',
      url: 'https://github.com/octo-org/demo/pull/45',
    },
  ],
  comments: { totalCount: 3 },
  createdAt: '2026-01-01T00:00:00Z',
  createdViaEmail: false,
  databaseId: 6944067904,
  fullDatabaseId: '6944067904',
  id: 'I_kwDOA3',
  includesCreatedEdit: false,
  isPinned: false,
  isReadByViewer: true,
  labels: [
    {
      color: 'd73a4a',
      createdAt: '2025-06-01T00:00:00Z',
      description: "Something isn't working",
      id: 'LA_kwDOA1',
      isDefault: true,
      name: 'bug',
      resourcePath: '/octo-org/demo/labels/bug',
      updatedAt: '2025-06-01T00:00:00Z',
      url: 'https://github.com/octo-org/demo/labels/bug',
    },
  ],
  lastEditedAt: null,
  locked: false,
  number: 42,
  parent: {
    __typename: 'Issue',
    id: 'I_kwDOA0',
    number: 7,
    state: 'OPEN',
    title: 'Adopt the SDK',
    url: 'https://github.com/octo-org/demo/issues/7',
  },
  projectItems: [],
  publishedAt: '2026-01-01T00:00:00Z',
  resourcePath: '/octo-org/demo/issues/42',
  state: 'OPEN',
  stateReason: null,
  timelineItems: [
    {
      __typename: 'CrossReferencedEvent',
      actor: hubot,
      createdAt: '2026-01-02T00:00:00Z',
      id: 'CRE_kwDOA1',
      isCrossRepository: false,
      referencedAt: '2026-01-02T00:00:00Z',
      resourcePath: '/octo-org/demo/pull/46',
      source: {
        __typename: 'PullRequest',
        id: 'PR_kwDOB0',
        number: 46,
        state: 'OPEN',
        title: 'Mention the issue',
        url: 'https://github.com/octo-org/demo/pull/46',
      },
      url: 'https://github.com/octo-org/demo/pull/46',
      willCloseTarget: false,
    },
    {
      __typename: 'CrossReferencedEvent',
      actor: null,
      createdAt: '2026-01-02T12:00:00Z',
      id: 'CRE_kwDOA2',
      isCrossRepository: true,
      referencedAt: '2026-01-02T12:00:00Z',
      resourcePath: '/octo-org/other/issues/9',
      source: {
        __typename: 'Issue',
        id: 'I_kwDOC0',
        number: 9,
        state: 'CLOSED',
        title: 'Track the SDK adoption',
        url: 'https://github.com/octo-org/other/issues/9',
      },
      url: 'https://github.com/octo-org/other/issues/9',
      willCloseTarget: false,
    },
  ],
  title: 'Use the SDK',
  titleHTML: 'Use the SDK',
  trackedIssuesCount: 0,
  updatedAt: '2026-01-03T00:00:00Z',
  url: 'https://github.com/octo-org/demo/issues/42',
  viewerCanAssign: true,
  viewerCanClose: true,
  viewerCanDelete: false,
  viewerCanLabel: true,
  viewerCanReact: true,
  viewerCanReopen: true,
  viewerCanSetFields: true,
  viewerCanSetMilestone: true,
  viewerCanSetStatus: true,
  viewerCanSubscribe: true,
  viewerCanType: true,
  viewerCanUpdate: true,
  viewerCanUpdateMetadata: true,
  viewerCannotUpdateReasons: [],
  viewerDidAuthor: false,
  viewerSubscription: 'SUBSCRIBED',
  viewerThreadSubscriptionFormAction: 'UNSUBSCRIBE',
  viewerThreadSubscriptionStatus: 'SUBSCRIBED_TO_THREAD',
};

export const issueConnections = [
  'assignees',
  'blockedBy',
  'closedByPullRequestsReferences',
  'labels',
  'projectItems',
  'timelineItems',
] as const;

export type IssueConnection = (typeof issueConnections)[number];

/** A connection as GitHub answers it when it was selected with `pageInfo { hasNextPage }`. */
export function connection(nodes: readonly unknown[], hasNextPage = false) {
  return { nodes, pageInfo: { hasNextPage } };
}

/** GitHub answers the state of a cross-reference's source under a name of its kind. */
function crossReferenceNode({ source, ...event }: Issue['timelineItems'][number]) {
  const { state, ...subject } = source;
  const named = source.__typename === 'Issue' ? { issueState: state } : { pullRequestState: state };
  return { ...event, source: { ...subject, ...named } };
}

/**
 * The node GitHub answers for an issue. `projectItems` replaces the issue's Project items with
 * nodes as GitHub answers them, and `truncated` names a connection that has a further page.
 */
export function issueNode(
  value: Issue,
  {
    projectItems,
    truncated,
  }: { projectItems?: readonly unknown[]; truncated?: IssueConnection } = {}
) {
  const nodes = {
    ...value,
    projectItems: projectItems ?? value.projectItems,
    timelineItems: value.timelineItems.map(crossReferenceNode),
  };
  return {
    ...value,
    ...Object.fromEntries(
      issueConnections.map((name) => [name, connection(nodes[name], name === truncated)])
    ),
  };
}

export function issueResponse(node: unknown) {
  return { data: { repository: { issue: node }, rateLimit: { cost: 1 } } };
}
