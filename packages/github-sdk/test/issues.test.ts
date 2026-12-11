import { expect, it } from 'vitest';
import { issue, issueConnections, issueNode, issueResponse } from './fixtures/issue-response.js';
import { graphqlHeaders } from './fixtures/repository-response.js';
import { json, withGitHubStub } from './helpers/github-stub.js';
import { drivenAdapterIntegrationTests } from './helpers/tags.js';

const graphqlFacts = {
  quota: {
    resource: 'graphql',
    limit: 5000,
    remaining: 4962,
    used: 38,
    resetAt: '2026-01-01T00:30:00.000Z',
    retryAfterSeconds: null,
    graphqlCost: 1,
  },
  scopes: ['gist', 'project', 'read:org', 'repo', 'workflow'],
};

const status = {
  __typename: 'ProjectV2ItemFieldSingleSelectValue',
  color: 'GREEN',
  createdAt: '2026-01-01T00:00:00Z',
  databaseId: 901,
  description: 'Work has started',
  descriptionHTML: 'Work has started',
  field: {
    __typename: 'ProjectV2SingleSelectField',
    dataType: 'SINGLE_SELECT',
    id: 'PVTSSF_1',
    name: 'Status',
  },
  id: 'PVTFSV_1',
  name: 'In Progress',
  nameHTML: 'In Progress',
  optionId: '47fc9ee4',
  updatedAt: '2026-01-02T00:00:00Z',
};
const estimate = {
  __typename: 'ProjectV2ItemFieldNumberValue',
  createdAt: '2026-01-01T00:00:00Z',
  databaseId: 902,
  field: { __typename: 'ProjectV2Field', dataType: 'NUMBER', id: 'PVTF_2', name: 'Estimate' },
  id: 'PVTFNV_2',
  number: 2.5,
  updatedAt: '2026-01-02T00:00:00Z',
};
const projectItem = {
  createdAt: '2026-01-01T00:00:00Z',
  fullDatabaseId: '118822',
  id: 'PVTI_1',
  isArchived: false,
  project: {
    closed: false,
    id: 'PVT_1',
    number: 7,
    owner: { __typename: 'Organization', id: 'O_1', login: 'octo-org' },
    title: 'Roadmap',
    url: 'https://github.com/orgs/octo-org/projects/7',
  },
  type: 'ISSUE',
  updatedAt: '2026-01-02T00:00:00Z',
};

it(
  'reads an issue with every field GitHub answered and each connection as a complete list',
  drivenAdapterIntegrationTests,
  async () => {
    await withGitHubStub(
      () => json(issueResponse(issueNode(issue)), graphqlHeaders),
      async ({ github }) => {
        const result = await github.readIssue(42);

        expect(result).toEqual({ ok: true, value: issue, ...graphqlFacts });
      }
    );
  }
);

it(
  'asks for the numbered issue of the configured repository and the named Project fields',
  drivenAdapterIntegrationTests,
  async () => {
    await withGitHubStub(
      () => json(issueResponse(issueNode(issue)), graphqlHeaders),
      async ({ github, requests }) => {
        await github.readIssue(42, { projectFields: ['Status', 'Estimate'] });

        expect(requests).toHaveLength(1);
        expect(requests[0]).toMatchObject({ method: 'POST', path: '/graphql' });
        expect(JSON.parse(requests[0].body)).toEqual({
          query: expect.stringMatching(/^query ReadIssue\(/),
          variables: {
            owner: 'octo-org',
            name: 'demo',
            number: 42,
            projectField0: 'Status',
            projectField1: 'Estimate',
          },
        });
      }
    );
  }
);

it(
  "reads each named Project field of an issue's Project items by its name",
  drivenAdapterIntegrationTests,
  async () => {
    const answered = [
      { ...projectItem, projectField0: status, projectField1: estimate, projectField2: null },
    ];

    await withGitHubStub(
      () => json(issueResponse(issueNode(issue, { projectItems: answered })), graphqlHeaders),
      async ({ github }) => {
        const result = await github.readIssue(42, {
          projectFields: ['Status', 'Estimate', 'Size'],
        });

        expect(result).toEqual({
          ok: true,
          value: {
            ...issue,
            projectItems: [
              { ...projectItem, fieldValues: { Status: status, Estimate: estimate, Size: null } },
            ],
          },
          ...graphqlFacts,
        });
      }
    );
  }
);

it.each([
  [
    'a date',
    {
      __typename: 'ProjectV2ItemFieldDateValue',
      createdAt: '2026-01-01T00:00:00Z',
      databaseId: 903,
      date: '2026-02-01',
      field: { __typename: 'ProjectV2Field', dataType: 'DATE', id: 'PVTF_3', name: 'Due' },
      id: 'PVTFDV_3',
      updatedAt: '2026-01-02T00:00:00Z',
    },
  ],
  [
    'an iteration',
    {
      __typename: 'ProjectV2ItemFieldIterationValue',
      createdAt: '2026-01-01T00:00:00Z',
      databaseId: 904,
      duration: 14,
      field: {
        __typename: 'ProjectV2IterationField',
        dataType: 'ITERATION',
        id: 'PVTIF_4',
        name: 'Sprint',
      },
      id: 'PVTFIV_4',
      iterationId: 'cfc16e4d',
      startDate: '2026-01-05',
      title: 'Sprint 1',
      titleHTML: 'Sprint 1',
      updatedAt: '2026-01-02T00:00:00Z',
    },
  ],
  [
    'text',
    {
      __typename: 'ProjectV2ItemFieldTextValue',
      createdAt: '2026-01-01T00:00:00Z',
      databaseId: null,
      field: { __typename: 'ProjectV2Field', dataType: 'TEXT', id: 'PVTF_5', name: 'Notes' },
      id: 'PVTFTV_5',
      text: 'Waiting on review',
      updatedAt: '2026-01-02T00:00:00Z',
    },
  ],
  ['a kind whose contents are not read', { __typename: 'ProjectV2ItemFieldLabelValue' }],
])(
  'reads a Project field value that holds %s',
  drivenAdapterIntegrationTests,
  async (_kind, value) => {
    const answered = [{ ...projectItem, projectField0: value }];

    await withGitHubStub(
      () => json(issueResponse(issueNode(issue, { projectItems: answered })), graphqlHeaders),
      async ({ github }) => {
        const result = await github.readIssue(42, { projectFields: ['Field'] });

        expect(result).toMatchObject({
          ok: true,
          value: { projectItems: [{ fieldValues: { Field: value } }] },
        });
      }
    );
  }
);

it.each([
  ['lacks a field of its kind', { ...status, optionId: undefined }],
  ['was not answered', undefined],
])(
  'fails as malformed when a named Project field value %s',
  drivenAdapterIntegrationTests,
  async (_reason, value) => {
    const answered = [{ ...projectItem, projectField0: value }];

    await withGitHubStub(
      () => json(issueResponse(issueNode(issue, { projectItems: answered })), graphqlHeaders),
      async ({ github }) => {
        const result = await github.readIssue(42, { projectFields: ['Status'] });

        expect(result).toMatchObject({
          ok: false,
          failure: {
            kind: 'malformed-response',
            message: expect.stringContaining('repository.issue.projectItems.nodes.0.projectField0'),
          },
        });
      }
    );
  }
);

it.each(issueConnections)(
  'fails as a whole when GitHub holds more %s than it returned',
  drivenAdapterIntegrationTests,
  async (truncated) => {
    await withGitHubStub(
      () => json(issueResponse(issueNode(issue, { truncated })), graphqlHeaders),
      async ({ github }) => {
        const result = await github.readIssue(42);

        expect(result).toEqual({
          ok: false,
          failure: {
            kind: 'incomplete-read',
            message: `repository.issue.${truncated}: GitHub holds more entries than it returned`,
          },
          ...graphqlFacts,
        });
      }
    );
  }
);

it(
  'reports a truncated answer that also breaks the schema as malformed',
  drivenAdapterIntegrationTests,
  async () => {
    const node = { ...issueNode(issue, { truncated: 'labels' }), title: null };

    await withGitHubStub(
      () => json(issueResponse(node), graphqlHeaders),
      async ({ github }) => {
        const result = await github.readIssue(42);

        expect(result).toMatchObject({ ok: false, failure: { kind: 'malformed-response' } });
      }
    );
  }
);

it(
  'reports an issue GitHub does not have as a not-found GraphQL error',
  drivenAdapterIntegrationTests,
  async () => {
    const notFound = {
      type: 'NOT_FOUND',
      path: ['repository', 'issue'],
      locations: [{ line: 3, column: 5 }],
      message: 'Could not resolve to an Issue with the number of 999.',
    };

    await withGitHubStub(
      () =>
        json(
          { data: { repository: { issue: null }, rateLimit: { cost: 1 } }, errors: [notFound] },
          graphqlHeaders
        ),
      async ({ github }) => {
        const result = await github.readIssue(999);

        expect(result).toEqual({
          ok: false,
          failure: { kind: 'graphql-errors', errors: [{ ...notFound, extensions: null }] },
          ...graphqlFacts,
        });
      }
    );
  }
);

it.each([0, -3, 1.5, Number.NaN])(
  'rejects %s as an issue number without calling GitHub',
  drivenAdapterIntegrationTests,
  async (number) => {
    await withGitHubStub(
      () => json(issueResponse(issueNode(issue)), graphqlHeaders),
      async ({ github, requests }) => {
        await expect(github.readIssue(number)).rejects.toThrow(RangeError);
        expect(requests).toHaveLength(0);
      }
    );
  }
);
