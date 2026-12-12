import type { ListedProjectItem, Project } from '../../src/index.js';
import { connection } from './issue-response.js';

// Shapes, nullability and value formats follow responses observed from GitHub's GraphQL API for
// the SDK's Project queries. Identifying values are replaced with placeholders.
const creator = {
  __typename: 'User',
  avatarUrl: 'https://avatars.githubusercontent.com/u/583231?v=4',
  id: 'U_kgDOAAjmXw',
  login: 'octocat',
  resourcePath: '/octocat',
  url: 'https://github.com/octocat',
};

const titleField = {
  __typename: 'ProjectV2Field',
  createdAt: '2026-12-12T02:52:27Z',
  dataType: 'TITLE',
  databaseId: 459431389,
  id: 'PVTF_title',
  isIssueField: false,
  name: 'Title',
  updatedAt: '2026-12-12T02:52:27Z',
} as const;

const statusField = {
  __typename: 'ProjectV2SingleSelectField',
  createdAt: '2026-12-12T02:52:27Z',
  dataType: 'SINGLE_SELECT',
  databaseId: 459431391,
  id: 'PVTSSF_status',
  isIssueField: false,
  name: 'Status',
  options: [
    {
      color: 'GREEN',
      description: "This item hasn't been started",
      descriptionHTML: "This item hasn't been started",
      id: 'f75ad846',
      name: 'Todo',
      nameHTML: 'Todo',
    },
    {
      color: 'YELLOW',
      description: 'This is actively being worked on',
      descriptionHTML: 'This is actively being worked on',
      id: '47fc9ee4',
      name: 'In Progress',
      nameHTML: 'In Progress',
    },
  ],
  updatedAt: '2026-12-12T02:52:27Z',
} as const;

export const project: Project = {
  closed: false,
  closedAt: null,
  createdAt: '2026-12-12T02:52:27Z',
  creator,
  fields: [titleField, statusField],
  fullDatabaseId: '29239242',
  id: 'PVT_roadmap',
  items: { totalCount: 4 },
  number: 7,
  owner: { __typename: 'Organization', id: 'O_kgDOAAjmXw', login: 'octo-org' },
  public: false,
  readme: null,
  resourcePath: '/orgs/octo-org/projects/7',
  shortDescription: null,
  template: false,
  title: 'Roadmap',
  updatedAt: '2026-12-12T06:41:03Z',
  url: 'https://github.com/orgs/octo-org/projects/7',
  viewerCanClose: true,
  viewerCanReopen: true,
  viewerCanUpdate: true,
};

export function projectNode(answered: Project, changes: Record<string, unknown> = {}) {
  return { ...answered, fields: connection(answered.fields), ...changes };
}

export function projectResponse(node: unknown) {
  return { data: { repositoryOwner: { projectV2: node }, rateLimit: { cost: 1 } } };
}

const fieldOf = ({ __typename, dataType, id, name }: typeof titleField | typeof statusField) => ({
  __typename,
  dataType,
  id,
  name,
});

export const titleValue = {
  __typename: 'ProjectV2ItemFieldTextValue',
  createdAt: '2026-12-12T02:52:40Z',
  databaseId: 1054855568,
  field: fieldOf(titleField),
  id: 'PVTFTV_title',
  text: 'Ship the roadmap',
  updatedAt: '2026-12-12T02:52:40Z',
} as const;

export const statusValue = {
  __typename: 'ProjectV2ItemFieldSingleSelectValue',
  color: 'YELLOW',
  createdAt: '2026-12-12T02:52:42Z',
  databaseId: 1054855638,
  description: 'This is actively being worked on',
  descriptionHTML: 'This is actively being worked on',
  field: fieldOf(statusField),
  id: 'PVTFSV_status',
  name: 'In Progress',
  nameHTML: 'In Progress',
  optionId: '47fc9ee4',
  updatedAt: '2026-12-12T02:52:51Z',
} as const;

export const repositoryValue = {
  __typename: 'ProjectV2ItemFieldRepositoryValue',
  field: {
    __typename: 'ProjectV2Field',
    dataType: 'REPOSITORY',
    id: 'PVTF_repo',
    name: 'Repository',
  },
} as const;

const repository = { id: 'R_kgDOQRKx9Q', nameWithOwner: 'octo-org/demo' };

export const issueItem: ListedProjectItem = {
  content: {
    __typename: 'Issue',
    id: 'I_42',
    number: 42,
    repository,
    state: 'OPEN',
    title: 'Ship the roadmap',
    updatedAt: '2026-12-11T16:49:12Z',
    url: 'https://github.com/octo-org/demo/issues/42',
  },
  createdAt: '2026-12-12T02:52:40Z',
  creator,
  fieldValues: [repositoryValue, titleValue, statusValue],
  fullDatabaseId: '338703192',
  id: 'PVTI_42',
  isArchived: false,
  type: 'ISSUE',
  updatedAt: '2026-12-12T02:52:52Z',
};

export const pullRequestItem: ListedProjectItem = {
  ...issueItem,
  content: {
    __typename: 'PullRequest',
    id: 'PR_43',
    number: 43,
    repository,
    state: 'MERGED',
    title: 'Ship the roadmap',
    updatedAt: '2026-12-11T16:49:25Z',
    url: 'https://github.com/octo-org/demo/pull/43',
  },
  id: 'PVTI_43',
  type: 'PULL_REQUEST',
};

export const draftItem: ListedProjectItem = {
  ...issueItem,
  content: {
    __typename: 'DraftIssue',
    body: 'A draft.',
    bodyHTML: '<p>A draft.</p>',
    bodyText: 'A draft.',
    createdAt: '2026-12-12T06:41:01Z',
    creator,
    id: 'DI_44',
    title: 'Ship the roadmap',
    updatedAt: '2026-12-12T06:41:01Z',
  },
  fieldValues: [titleValue],
  id: 'PVTI_44',
  type: 'DRAFT_ISSUE',
};

export const redactedItem: ListedProjectItem = {
  ...issueItem,
  content: null,
  fieldValues: [],
  id: 'PVTI_45',
  type: 'REDACTED',
};

/** GitHub answers the state of an issue and of a pull request under a name of its kind. */
function contentNode(content: ListedProjectItem['content']) {
  if (content === null || content.__typename === 'DraftIssue') return content;
  const { state, ...reference } = content;
  return content.__typename === 'Issue'
    ? { ...reference, issueState: state }
    : { ...reference, pullRequestState: state };
}

export function itemNode(item: ListedProjectItem, changes: Record<string, unknown> = {}) {
  return {
    ...item,
    content: contentNode(item.content),
    fieldValues: connection(item.fieldValues),
    ...changes,
  };
}

interface PageOptions {
  readonly endCursor?: string | null;
  readonly totalCount?: number;
  readonly projectId?: string;
}

/** A page of the Project's items as GitHub answers it. A page with an `endCursor` has another. */
export function itemPage(nodes: readonly unknown[], options: PageOptions = {}) {
  const { endCursor = null, totalCount = nodes.length, projectId = project.id } = options;
  return {
    data: {
      repositoryOwner: {
        projectV2: {
          id: projectId,
          items: { totalCount, nodes, pageInfo: { hasNextPage: endCursor !== null, endCursor } },
        },
      },
      rateLimit: { cost: 1 },
    },
  };
}
