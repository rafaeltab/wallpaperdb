import type { ListedProjectItem, Project, ProjectFieldValue } from '@wallpaperdb/github-sdk';

const octocat = {
  __typename: 'User',
  avatarUrl: 'https://avatars.githubusercontent.com/octocat',
  id: 'U_octocat',
  login: 'octocat',
  resourcePath: '/octocat',
  url: 'https://github.com/octocat',
};

const createdAt = '2026-01-01T00:00:00Z';

const field = (databaseId: number, name: string, dataType: Project['fields'][number]['dataType']) =>
  ({
    __typename: 'ProjectV2Field',
    createdAt,
    dataType,
    databaseId,
    id: `PVTF_${databaseId}`,
    isIssueField: false,
    name,
    updatedAt: createdAt,
  }) as const;

export const statusOptions = [
  {
    color: 'GREEN',
    description: "This item hasn't been started",
    descriptionHTML: "This item hasn't been started",
    id: '0c8f4cf1',
    name: 'Todo',
    nameHTML: 'Todo',
  },
  {
    color: 'YELLOW',
    description: 'This is actively being worked on',
    descriptionHTML: 'This is actively being worked on',
    id: '9c638a8d',
    name: 'In Progress',
    nameHTML: 'In Progress',
  },
  {
    color: 'PURPLE',
    description: 'This has been completed',
    descriptionHTML: 'This has been completed',
    id: '70f0c159',
    name: 'Done',
    nameHTML: 'Done',
  },
] as const;

/** What a consumer reads from a tester started for `octocat/demo` before any DSL call. */
export const newProject: Project = {
  closed: false,
  closedAt: null,
  createdAt,
  creator: octocat,
  fields: [
    field(1, 'Title', 'TITLE'),
    field(2, 'Assignees', 'ASSIGNEES'),
    {
      ...field(3, 'Status', 'SINGLE_SELECT'),
      __typename: 'ProjectV2SingleSelectField',
      id: 'PVTSSF_3',
      options: [...statusOptions],
    },
    field(4, 'Labels', 'LABELS'),
    field(5, 'Linked pull requests', 'LINKED_PULL_REQUESTS'),
    field(6, 'Milestone', 'MILESTONE'),
    field(7, 'Repository', 'REPOSITORY'),
    field(8, 'Reviewers', 'REVIEWERS'),
    field(9, 'Parent issue', 'PARENT_ISSUE'),
    field(10, 'Sub-issues progress', 'SUB_ISSUES_PROGRESS'),
    field(11, 'Created', 'CREATED'),
    field(12, 'Updated', 'UPDATED'),
    field(13, 'Closed', 'CLOSED'),
  ],
  fullDatabaseId: '1',
  id: 'PVT_octocat_1',
  items: { totalCount: 0 },
  number: 1,
  owner: { __typename: 'User', id: 'U_octocat', login: 'octocat' },
  public: false,
  readme: null,
  resourcePath: '/users/octocat/projects/1',
  shortDescription: null,
  template: false,
  title: 'Project 1',
  updatedAt: createdAt,
  url: 'https://github.com/users/octocat/projects/1',
  viewerCanClose: true,
  viewerCanReopen: true,
  viewerCanUpdate: true,
};

export const repositoryValue: ProjectFieldValue = {
  __typename: 'ProjectV2ItemFieldRepositoryValue',
  field: { __typename: 'ProjectV2Field', dataType: 'REPOSITORY', id: 'PVTF_7', name: 'Repository' },
};

export const titleValue = (sequence: number, text: string): ProjectFieldValue => ({
  __typename: 'ProjectV2ItemFieldTextValue',
  createdAt,
  databaseId: sequence,
  field: { __typename: 'ProjectV2Field', dataType: 'TITLE', id: 'PVTF_1', name: 'Title' },
  id: `PVTFTV_${sequence}`,
  text,
  updatedAt: createdAt,
});

export const statusValue = (sequence: number, name: string): ProjectFieldValue => {
  const { id, ...option } = statusOptions.find((candidate) => candidate.name === name) ?? {
    ...statusOptions[0],
  };
  return {
    __typename: 'ProjectV2ItemFieldSingleSelectValue',
    ...option,
    createdAt,
    databaseId: sequence,
    field: {
      __typename: 'ProjectV2SingleSelectField',
      dataType: 'SINGLE_SELECT',
      id: 'PVTSSF_3',
      name: 'Status',
    },
    id: `PVTFSV_${sequence}`,
    optionId: id,
    updatedAt: createdAt,
  };
};

/**
 * What a consumer lists after `addProjectItem(createIssue({ title: 'Use the SDK' }))` as the first
 * DSL calls on a tester started for `octocat/demo`.
 */
export const newIssueItem: ListedProjectItem = {
  content: {
    __typename: 'Issue',
    id: 'I_1',
    number: 1,
    repository: { id: 'R_octocat_demo', nameWithOwner: 'octocat/demo' },
    state: 'OPEN',
    title: 'Use the SDK',
    updatedAt: createdAt,
    url: 'https://github.com/octocat/demo/issues/1',
  },
  createdAt,
  creator: octocat,
  fieldValues: [repositoryValue, titleValue(1, 'Use the SDK')],
  fullDatabaseId: '1',
  id: 'PVTI_1',
  isArchived: false,
  type: 'ISSUE',
  updatedAt: createdAt,
};
