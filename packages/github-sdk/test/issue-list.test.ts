import { expect, it } from 'vitest';
import { issue, issueNode } from './fixtures/issue-response.js';
import { graphqlHeaders } from './fixtures/repository-response.js';
import { json, type StubbedRequest, withGitHubStub } from './helpers/github-stub.js';
import { drivenAdapterIntegrationTests } from './helpers/tags.js';

const numbered = (number: number) => ({ ...issue, number, id: `I_${number}` });

interface PageOptions {
  readonly endCursor?: string | null;
  readonly totalCount?: number;
  readonly cost?: number;
}

/** A page of the issue list as GitHub answers it. A page with an `endCursor` announces another. */
function issuePage(nodes: readonly unknown[], options: PageOptions = {}) {
  const { endCursor = null, totalCount = nodes.length, cost = 1 } = options;
  return {
    data: {
      repository: {
        issues: { totalCount, nodes, pageInfo: { hasNextPage: endCursor !== null, endCursor } },
      },
      rateLimit: { cost },
    },
  };
}

const variablesOf = (request: StubbedRequest) => JSON.parse(request.body).variables;
const usedHeaders = (used: number) => ({
  ...graphqlHeaders,
  'x-ratelimit-used': String(used),
  'x-ratelimit-remaining': String(5000 - used),
});

it(
  'lists the issues of every page in order, with a request for each page',
  drivenAdapterIntegrationTests,
  async () => {
    const pages = [
      json(
        issuePage([issueNode(numbered(1)), issueNode(numbered(2))], {
          endCursor: 'cursor-2',
          totalCount: 3,
          cost: 6,
        }),
        usedHeaders(6)
      ),
      json(issuePage([issueNode(numbered(3))], { totalCount: 3 }), usedHeaders(7)),
    ];

    await withGitHubStub(
      () => pages.shift() ?? 'drop',
      async ({ github, requests }) => {
        const result = await github.listIssues();

        expect(result).toEqual({
          ok: true,
          value: { issues: [numbered(1), numbered(2), numbered(3)], totalCount: 3 },
          quota: {
            resource: 'graphql',
            limit: 5000,
            remaining: 4993,
            used: 7,
            resetAt: '2026-01-01T00:30:00.000Z',
            retryAfterSeconds: null,
            graphqlCost: 7,
          },
          scopes: ['gist', 'project', 'read:org', 'repo', 'workflow'],
        });
        expect(JSON.parse(requests[0].body).query).toMatch(/^query ListIssues\(/);
        expect(requests.map(variablesOf)).toEqual([
          { owner: 'octo-org', name: 'demo', first: 100, after: null, states: null },
          { owner: 'octo-org', name: 'demo', first: 100, after: 'cursor-2', states: null },
        ]);
      }
    );
  }
);

it(
  'asks for the states, page size and Project fields the caller names',
  drivenAdapterIntegrationTests,
  async () => {
    await withGitHubStub(
      () => json(issuePage([]), graphqlHeaders),
      async ({ github, requests }) => {
        const result = await github.listIssues({
          states: ['OPEN'],
          pageSize: 25,
          projectFields: ['Status'],
        });

        expect(result).toMatchObject({ ok: true, value: { issues: [], totalCount: 0 } });
        expect(requests.map(variablesOf)).toEqual([
          {
            owner: 'octo-org',
            name: 'demo',
            first: 25,
            after: null,
            states: ['OPEN'],
            projectField0: 'Status',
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
        issuePage([issueNode(numbered(1)), issueNode(numbered(2))], {
          endCursor: 'cursor-2',
          totalCount: 9,
        }),
        graphqlHeaders
      ),
      json(
        issuePage([issueNode(numbered(3))], { endCursor: 'cursor-3', totalCount: 9 }),
        graphqlHeaders
      ),
    ];

    await withGitHubStub(
      () => pages.shift() ?? 'drop',
      async ({ github, requests }) => {
        const result = await github.listIssues({ limit: 3, pageSize: 2 });

        expect(result).toMatchObject({
          ok: true,
          value: { issues: [numbered(1), numbered(2), numbered(3)], totalCount: 9 },
        });
        expect(requests.map(variablesOf)).toMatchObject([
          { first: 2, after: null },
          { first: 1, after: 'cursor-2' },
        ]);
      }
    );
  }
);

it(
  'returns no more than the limit when GitHub answers with more than it was asked for',
  drivenAdapterIntegrationTests,
  async () => {
    await withGitHubStub(
      () =>
        json(issuePage([issueNode(numbered(1)), issueNode(numbered(2))], { totalCount: 2 }), {
          ...graphqlHeaders,
        }),
      async ({ github }) => {
        const result = await github.listIssues({ limit: 1 });

        expect(result).toMatchObject({ ok: true, value: { issues: [numbered(1)], totalCount: 2 } });
      }
    );
  }
);

it(
  'fails as a whole, with no partial list, when a later page cannot be read',
  drivenAdapterIntegrationTests,
  async () => {
    const pages = [
      json(issuePage([issueNode(numbered(1))], { endCursor: 'cursor-1', cost: 2 }), graphqlHeaders),
      json({ message: 'Server Error' }, {}, 502),
    ];

    await withGitHubStub(
      () => pages.shift() ?? 'drop',
      async ({ github, requests }) => {
        const result = await github.listIssues();

        expect(result).toEqual({
          ok: false,
          failure: { kind: 'server-error', status: 502, message: 'Server Error' },
          quota: {
            resource: null,
            limit: null,
            remaining: null,
            used: null,
            resetAt: null,
            retryAfterSeconds: null,
            graphqlCost: 2,
          },
          scopes: null,
        });
        expect(requests).toHaveLength(2);
      }
    );
  }
);

it.each([
  [
    'announces a further page without its cursor',
    {
      data: {
        repository: {
          issues: {
            totalCount: 2,
            nodes: [issueNode(numbered(1))],
            pageInfo: { hasNextPage: true, endCursor: null },
          },
        },
        rateLimit: { cost: 1 },
      },
    },
    'repository.issues: GitHub announced a further page without its cursor',
  ],
  [
    'announces a further page after one that holds nothing',
    issuePage([], { endCursor: 'cursor-0', totalCount: 2 }),
    'GitHub announced a further page after one that holds nothing',
  ],
  [
    'does not return a connection of a listed issue completely',
    issuePage([issueNode(numbered(1)), issueNode(numbered(2), { truncated: 'assignees' })]),
    'repository.issues.nodes.1.assignees: GitHub holds more entries than it returned',
  ],
])(
  'fails the list as an incomplete read when GitHub %s',
  drivenAdapterIntegrationTests,
  async (_case, page, message) => {
    await withGitHubStub(
      () => json(page, graphqlHeaders),
      async ({ github, requests }) => {
        const result = await github.listIssues();

        expect(result).toMatchObject({ ok: false, failure: { kind: 'incomplete-read', message } });
        expect(requests).toHaveLength(1);
      }
    );
  }
);

it(
  'fails as a whole when the caller cancels while a later page is read',
  drivenAdapterIntegrationTests,
  async () => {
    const cancellation = new AbortController();
    const firstPage = json(
      issuePage([issueNode(numbered(1))], { endCursor: 'cursor-1' }),
      graphqlHeaders
    );

    await withGitHubStub(
      (request) => {
        if (variablesOf(request).after === null) return firstPage;
        cancellation.abort();
        return 'hang';
      },
      async ({ github, requests }) => {
        const result = await github.listIssues({ signal: cancellation.signal });

        expect(result).toMatchObject({ ok: false, failure: { kind: 'cancelled' } });
        expect(requests).toHaveLength(2);
      }
    );
  }
);

it.each([
  ['a page size of 0', { pageSize: 0 }, 'A page holds between 1 and 100 entries, not 0.'],
  ['a page size above 100', { pageSize: 101 }, 'A page holds between 1 and 100 entries, not 101.'],
  ['a fractional page size', { pageSize: 2.5 }, 'A page holds between 1 and 100 entries, not 2.5.'],
  ['a limit of 0', { limit: 0 }, 'A limit is a positive integer, not 0.'],
  ['a fractional limit', { limit: 1.5 }, 'A limit is a positive integer, not 1.5.'],
])(
  'rejects %s without calling GitHub',
  drivenAdapterIntegrationTests,
  async (_case, options, message) => {
    await withGitHubStub(
      () => json(issuePage([]), graphqlHeaders),
      async ({ github, requests }) => {
        await expect(github.listIssues(options)).rejects.toThrow(new RangeError(message));
        expect(requests).toHaveLength(0);
      }
    );
  }
);
