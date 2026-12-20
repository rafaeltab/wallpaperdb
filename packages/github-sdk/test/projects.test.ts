import { expect, it } from 'vitest';
import { connection } from './fixtures/issue-response.js';
import {
  draftItem,
  issueItem,
  itemNode,
  itemPage,
  project,
  projectNode,
  projectResponse,
  pullRequestItem,
  redactedItem,
  repositoryValue,
  statusValue,
} from './fixtures/project-response.js';
import { graphqlHeaders } from './fixtures/repository-response.js';
import { json, type StubbedRequest, withGitHubStub } from './helpers/github-stub.js';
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

const missingOwner = { data: { repositoryOwner: null, rateLimit: { cost: 1 } } };
const variablesOf = (request: StubbedRequest) => JSON.parse(request.body).variables;
const numbered = (number: number) => ({ ...issueItem, id: `PVTI_${number}` });

it(
  'reads the configured Project with every field GitHub answered and its fields as a complete list',
  drivenAdapterIntegrationTests,
  async () => {
    await withGitHubStub(
      () => json(projectResponse(projectNode(project)), graphqlHeaders),
      async ({ github, requests }) => {
        const result = await github.readProject();

        expect(result).toEqual({ ok: true, value: project, ...graphqlFacts });
        expect(JSON.parse(requests[0].body)).toEqual({
          query: expect.stringMatching(/^query ReadProject\(/),
          variables: { owner: 'octo-org', number: 7 },
        });
      }
    );
  }
);

it(
  'reads whether the viewer can update the Project and how many items it lists',
  drivenAdapterIntegrationTests,
  async () => {
    const answered = projectNode(project, { viewerCanUpdate: false, items: { totalCount: 12 } });

    await withGitHubStub(
      () => json(projectResponse(answered), graphqlHeaders),
      async ({ github }) => {
        const result = await github.readProject();

        expect(result).toMatchObject({
          ok: true,
          value: { viewerCanUpdate: false, items: { totalCount: 12 } },
        });
      }
    );
  }
);

const fieldCommon = {
  createdAt: '2026-12-12T02:52:27Z',
  databaseId: 459431500,
  id: 'PVTF_other',
  isIssueField: false,
  updatedAt: '2026-12-12T02:52:27Z',
};
const sprint = {
  duration: 14,
  id: 'cfc16e4d',
  startDate: '2026-01-05',
  title: 'Sprint 1',
  titleHTML: 'Sprint 1',
};

it.each([
  [
    'an iteration field with its iterations',
    {
      __typename: 'ProjectV2IterationField',
      ...fieldCommon,
      configuration: { completedIterations: [], duration: 14, iterations: [sprint], startDay: 1 },
      dataType: 'ITERATION',
      name: 'Sprint',
    },
  ],
  [
    'a field of a kind without contents of its own',
    {
      __typename: 'ProjectV2MultiSelectField',
      ...fieldCommon,
      dataType: 'MULTI_SELECT',
      name: 'Areas',
    },
  ],
])(
  'reads %s among the fields of the Project',
  drivenAdapterIntegrationTests,
  async (_kind, field) => {
    const answered = projectNode(project, { fields: connection([field]) });

    await withGitHubStub(
      () => json(projectResponse(answered), graphqlHeaders),
      async ({ github }) => {
        const result = await github.readProject();

        expect(result).toMatchObject({ ok: true, value: { fields: [field] } });
      }
    );
  }
);

it(
  'fails as a whole when the Project has more fields than GitHub returned',
  drivenAdapterIntegrationTests,
  async () => {
    const answered = projectNode(project, { fields: connection(project.fields, true) });

    await withGitHubStub(
      () => json(projectResponse(answered), graphqlHeaders),
      async ({ github }) => {
        const result = await github.readProject();

        expect(result).toEqual({
          ok: false,
          failure: {
            kind: 'incomplete-read',
            message: 'repositoryOwner.projectV2.fields: GitHub holds more entries than it returned',
          },
          ...graphqlFacts,
        });
      }
    );
  }
);

it.each([
  ['a field the Project always has is missing', { viewerCanUpdate: undefined }],
  [
    'a single-select field lacks its options',
    { fields: connection([{ ...project.fields[1], options: undefined }]) },
  ],
])('fails as malformed when %s', drivenAdapterIntegrationTests, async (_reason, changes) => {
  await withGitHubStub(
    () => json(projectResponse(projectNode(project, changes)), graphqlHeaders),
    async ({ github }) => {
      const result = await github.readProject();

      expect(result).toMatchObject({ ok: false, failure: { kind: 'malformed-response' } });
    }
  );
});

it(
  'reports a Project of an owner GitHub does not have as not found',
  drivenAdapterIntegrationTests,
  async () => {
    await withGitHubStub(
      () => json(missingOwner, graphqlHeaders),
      async ({ github }) => {
        const failure = {
          kind: 'not-found',
          status: 200,
          message: 'GitHub has no user or organization octo-org.',
        };

        const read = await github.readProject();
        const listed = await github.listProjectItems();

        expect(read).toEqual({ ok: false, failure, ...graphqlFacts });
        expect(listed).toEqual({ ok: false, failure, ...graphqlFacts });
      }
    );
  }
);

it(
  'reports a Project number the owner does not have as not found',
  drivenAdapterIntegrationTests,
  async () => {
    const error = {
      type: 'NOT_FOUND',
      path: ['repositoryOwner', 'projectV2'],
      locations: [{ line: 4, column: 7 }],
      message: 'Could not resolve to a ProjectV2 with the number 7.',
    };
    const answered = {
      data: {
        repository: { defaultBranchRef: null },
        repositoryOwner: { projectV2: null },
        rateLimit: { cost: 1 },
      },
      errors: [error],
    };

    await withGitHubStub(
      () => json(answered, graphqlHeaders),
      async ({ github }) => {
        const failure = { kind: 'not-found', status: 200, message: 'octo-org has no Project 7.' };

        const read = await github.readProject();
        const listed = await github.listProjectItems();
        const indexed = await github.readProjectIndex();
        const access = await github.checkProjectAccess();

        expect(read).toEqual({ ok: false, failure, ...graphqlFacts });
        expect(listed).toEqual({ ok: false, failure, ...graphqlFacts });
        expect(indexed).toEqual({ ok: false, failure, ...graphqlFacts });
        expect(access).toEqual({ ok: false, failure, ...graphqlFacts });
      }
    );
  }
);

it(
  'lists the items of every page in order, with a request for each page',
  drivenAdapterIntegrationTests,
  async () => {
    const pages = [
      json(
        itemPage([itemNode(numbered(1)), itemNode(numbered(2))], {
          endCursor: 'cursor-2',
          totalCount: 3,
        }),
        graphqlHeaders
      ),
      json(itemPage([itemNode(numbered(3))], { totalCount: 3 }), graphqlHeaders),
    ];

    await withGitHubStub(
      () => pages.shift() ?? 'drop',
      async ({ github, requests }) => {
        const result = await github.listProjectItems();

        expect(result).toEqual({
          ok: true,
          value: {
            projectId: project.id,
            items: [numbered(1), numbered(2), numbered(3)],
            totalCount: 3,
          },
          quota: { ...graphqlFacts.quota, graphqlCost: 2 },
          scopes: graphqlFacts.scopes,
        });
        expect(JSON.parse(requests[0].body).query).toMatch(/^query ListProjectItems\(/);
        const asked = { owner: 'octo-org', number: 7, first: 100, query: '', archivedStates: null };
        expect(requests.map(variablesOf)).toEqual([
          { ...asked, after: null },
          { ...asked, after: 'cursor-2' },
        ]);
      }
    );
  }
);

it(
  'asks for the filter query, archived states and page size the caller names',
  drivenAdapterIntegrationTests,
  async () => {
    await withGitHubStub(
      () => json(itemPage([]), graphqlHeaders),
      async ({ github, requests }) => {
        const result = await github.listProjectItems({
          query: 'is:issue updated:>=2026-01-01',
          archivedStates: ['ARCHIVED', 'NOT_ARCHIVED'],
          pageSize: 25,
        });

        expect(result).toMatchObject({ ok: true, value: { items: [], totalCount: 0 } });
        expect(requests.map(variablesOf)).toEqual([
          {
            owner: 'octo-org',
            number: 7,
            first: 25,
            after: null,
            query: 'is:issue updated:>=2026-01-01',
            archivedStates: ['ARCHIVED', 'NOT_ARCHIVED'],
          },
        ]);
      }
    );
  }
);

it(
  'stops at the limit, asking each page for no more than is left to read',
  drivenAdapterIntegrationTests,
  async () => {
    const pages = [
      json(
        itemPage([itemNode(numbered(1)), itemNode(numbered(2))], {
          endCursor: 'cursor-2',
          totalCount: 9,
        }),
        graphqlHeaders
      ),
      json(
        itemPage([itemNode(numbered(3))], { endCursor: 'cursor-3', totalCount: 9 }),
        graphqlHeaders
      ),
    ];

    await withGitHubStub(
      () => pages.shift() ?? 'drop',
      async ({ github, requests }) => {
        const result = await github.listProjectItems({ limit: 3, pageSize: 2 });

        expect(result).toMatchObject({
          ok: true,
          value: { items: [numbered(1), numbered(2), numbered(3)], totalCount: 9 },
        });
        expect(requests.map((request) => variablesOf(request).first)).toEqual([2, 1]);
      }
    );
  }
);

it(
  'reads an item for an issue, a pull request, a draft and content the viewer cannot see',
  drivenAdapterIntegrationTests,
  async () => {
    const items = [issueItem, pullRequestItem, draftItem, redactedItem];

    await withGitHubStub(
      () => json(itemPage(items.map((item) => itemNode(item))), graphqlHeaders),
      async ({ github }) => {
        const result = await github.listProjectItems();

        expect(result).toEqual({
          ok: true,
          value: { projectId: project.id, items, totalCount: 4 },
          ...graphqlFacts,
        });
      }
    );
  }
);

it(
  'reports a field value of a kind GitHub answered without its field by its kind alone',
  drivenAdapterIntegrationTests,
  async () => {
    const answered = itemNode(issueItem, {
      fieldValues: connection([{ __typename: 'ProjectV2ItemIssueFieldValue' }, repositoryValue]),
    });

    await withGitHubStub(
      () => json(itemPage([answered]), graphqlHeaders),
      async ({ github }) => {
        const result = await github.listProjectItems();

        expect(result).toMatchObject({
          ok: true,
          value: {
            items: [
              {
                fieldValues: [
                  { __typename: 'ProjectV2ItemIssueFieldValue', field: null },
                  repositoryValue,
                ],
              },
            ],
          },
        });
      }
    );
  }
);

it.each([
  [
    'an item has more field values than GitHub returned',
    itemPage([itemNode(issueItem, { fieldValues: connection([statusValue], true) })]),
    'repositoryOwner.projectV2.items.nodes.0.fieldValues: GitHub holds more entries than it returned',
  ],
  [
    'GitHub announces a further page without its cursor',
    {
      data: {
        repositoryOwner: {
          projectV2: {
            id: project.id,
            items: {
              totalCount: 5,
              nodes: [itemNode(issueItem)],
              pageInfo: { hasNextPage: true, endCursor: null },
            },
          },
        },
        rateLimit: { cost: 1 },
      },
    },
    'repositoryOwner.projectV2.items: GitHub announced a further page without its cursor',
  ],
])(
  'fails as a whole when %s',
  drivenAdapterIntegrationTests,
  async (_reason, answered, message) => {
    await withGitHubStub(
      () => json(answered, graphqlHeaders),
      async ({ github }) => {
        const result = await github.listProjectItems();

        expect(result).toEqual({
          ok: false,
          failure: { kind: 'incomplete-read', message },
          ...graphqlFacts,
        });
      }
    );
  }
);

it('returns no item when a later page cannot be read', drivenAdapterIntegrationTests, async () => {
  const pages = [
    json(
      itemPage([itemNode(numbered(1))], { endCursor: 'cursor-1', totalCount: 2 }),
      graphqlHeaders
    ),
    json({ message: 'Server Error' }, {}, 502),
  ];

  await withGitHubStub(
    () => pages.shift() ?? 'drop',
    async ({ github }) => {
      const result = await github.listProjectItems();

      expect(result).toMatchObject({
        ok: false,
        failure: { kind: 'server-error', status: 502 },
      });
      expect(result).not.toHaveProperty('value');
    }
  );
});

it(
  'fails as a whole when a later page belongs to another Project',
  drivenAdapterIntegrationTests,
  async () => {
    const pages = [
      json(
        itemPage([itemNode(numbered(1))], { endCursor: 'cursor-1', totalCount: 2 }),
        graphqlHeaders
      ),
      json(
        itemPage([itemNode(numbered(2))], { totalCount: 2, projectId: 'PVT_other' }),
        graphqlHeaders
      ),
    ];

    await withGitHubStub(
      () => pages.shift() ?? 'drop',
      async ({ github }) => {
        const result = await github.listProjectItems();

        expect(result).toEqual({
          ok: false,
          failure: {
            kind: 'incomplete-read',
            message: 'The pages GitHub answered belong to different Projects',
          },
          quota: { ...graphqlFacts.quota, graphqlCost: 2 },
          scopes: graphqlFacts.scopes,
        });
      }
    );
  }
);

it.each([
  [{ pageSize: 101 }, 'A page holds between 1 and 100 entries, not 101.'],
  [{ limit: 0 }, 'A limit is a positive integer, not 0.'],
])('rejects %s without calling GitHub', drivenAdapterIntegrationTests, async (options, message) => {
  await withGitHubStub(
    () => 'drop',
    async ({ github, requests }) => {
      await expect(github.listProjectItems(options)).rejects.toThrow(new RangeError(message));
      expect(requests).toHaveLength(0);
    }
  );
});
