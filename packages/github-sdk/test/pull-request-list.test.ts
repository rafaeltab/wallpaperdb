import { expect, it } from 'vitest';
import { pullRequest, pullRequestNode } from './fixtures/pull-request-response.js';
import { graphqlHeaders } from './fixtures/repository-response.js';
import { json, type StubbedRequest, withGitHubStub } from './helpers/github-stub.js';
import { drivenAdapterIntegrationTests } from './helpers/tags.js';

const numbered = (number: number) => ({ ...pullRequest, number, id: `PR_${number}` });

interface PageOptions {
  readonly endCursor?: string | null;
  readonly hasNextPage?: boolean;
  readonly totalCount?: number;
  readonly cost?: number;
}

/** A page of the pull request list as GitHub answers it. A page with an `endCursor` announces another. */
function pullRequestPage(numbers: readonly number[], options: PageOptions = {}) {
  const { endCursor = null, totalCount = numbers.length, cost = 1 } = options;
  const { hasNextPage = endCursor !== null } = options;
  return {
    data: {
      repository: {
        pullRequests: {
          totalCount,
          nodes: numbers.map((number) => pullRequestNode(numbered(number))),
          pageInfo: { hasNextPage, endCursor },
        },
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
const everything = { states: null, head: null, base: null };

it(
  'lists the pull requests of every page in order, with a request for each page',
  drivenAdapterIntegrationTests,
  async () => {
    const pages = [
      json(
        pullRequestPage([1, 2], { endCursor: 'cursor-2', totalCount: 3, cost: 5 }),
        usedHeaders(5)
      ),
      json(pullRequestPage([3], { totalCount: 3 }), usedHeaders(6)),
    ];

    await withGitHubStub(
      () => pages.shift() ?? 'drop',
      async ({ github, requests }) => {
        const result = await github.listPullRequests();

        expect(result).toEqual({
          ok: true,
          value: { pullRequests: [numbered(1), numbered(2), numbered(3)], totalCount: 3 },
          quota: {
            resource: 'graphql',
            limit: 5000,
            remaining: 4994,
            used: 6,
            resetAt: '2026-01-01T00:30:00.000Z',
            retryAfterSeconds: null,
            graphqlCost: 6,
          },
          scopes: ['gist', 'project', 'read:org', 'repo', 'workflow'],
        });
        expect(JSON.parse(requests[0].body).query).toMatch(/^query ListPullRequests\(/);
        expect(requests.map(variablesOf)).toEqual([
          { owner: 'octo-org', name: 'demo', first: 100, after: null, ...everything },
          { owner: 'octo-org', name: 'demo', first: 100, after: 'cursor-2', ...everything },
        ]);
      }
    );
  }
);

it(
  'asks for the head, base, states and page size the caller names, oldest first',
  drivenAdapterIntegrationTests,
  async () => {
    await withGitHubStub(
      () => json(pullRequestPage([1]), graphqlHeaders),
      async ({ github, requests }) => {
        await github.listPullRequests({
          head: 'use-the-sdk',
          base: 'main',
          states: ['OPEN', 'MERGED'],
          pageSize: 20,
        });

        const { query, variables } = JSON.parse(requests[0].body);
        expect(variables).toEqual({
          owner: 'octo-org',
          name: 'demo',
          first: 20,
          after: null,
          states: ['OPEN', 'MERGED'],
          head: 'use-the-sdk',
          base: 'main',
        });
        expect(query).toContain(
          'pullRequests(first: $first, after: $after, states: $states, headRefName: $head, baseRefName: $base, orderBy: { field: CREATED_AT, direction: ASC })'
        );
      }
    );
  }
);

it(
  'stops at the limit, asking each page for no more than is left to read',
  drivenAdapterIntegrationTests,
  async () => {
    const pages = [
      json(pullRequestPage([1, 2], { endCursor: 'cursor-2', totalCount: 9 }), graphqlHeaders),
      json(pullRequestPage([3], { endCursor: 'cursor-3', totalCount: 9 }), graphqlHeaders),
    ];

    await withGitHubStub(
      () => pages.shift() ?? 'drop',
      async ({ github, requests }) => {
        const result = await github.listPullRequests({ limit: 3, pageSize: 2 });

        expect(result).toMatchObject({
          ok: true,
          value: { pullRequests: [numbered(1), numbered(2), numbered(3)], totalCount: 9 },
        });
        expect(requests.map(variablesOf)).toMatchObject([{ first: 2 }, { first: 1 }]);
      }
    );
  }
);

it(
  'fails as a whole, with no partial list, when a later page cannot be read',
  drivenAdapterIntegrationTests,
  async () => {
    const pages = [
      json(pullRequestPage([1, 2], { endCursor: 'cursor-2', totalCount: 3 }), graphqlHeaders),
      json({ message: 'Server Error' }, {}, 502),
    ];

    await withGitHubStub(
      () => pages.shift() ?? 'drop',
      async ({ github }) => {
        const result = await github.listPullRequests();

        expect(result).toMatchObject({ ok: false, failure: { kind: 'server-error', status: 502 } });
        expect(result).not.toHaveProperty('value');
      }
    );
  }
);

it(
  'fails the list as an incomplete read when GitHub announces a further page without its cursor',
  drivenAdapterIntegrationTests,
  async () => {
    await withGitHubStub(
      () => json(pullRequestPage([1], { hasNextPage: true, totalCount: 2 }), graphqlHeaders),
      async ({ github }) => {
        const result = await github.listPullRequests();

        expect(result).toMatchObject({
          ok: false,
          failure: {
            kind: 'incomplete-read',
            message: 'repository.pullRequests: GitHub announced a further page without its cursor',
          },
        });
      }
    );
  }
);

it.each([
  ['a page size of 0', { pageSize: 0 }, 'A page holds between 1 and 100 entries, not 0.'],
  ['a limit of 0', { limit: 0 }, 'A limit is a positive integer, not 0.'],
])(
  'rejects %s without calling GitHub',
  drivenAdapterIntegrationTests,
  async (_given, options, message) => {
    await withGitHubStub(
      () => json(pullRequestPage([1]), graphqlHeaders),
      async ({ github, requests }) => {
        const rejection = await github
          .listPullRequests(options)
          .catch((error: unknown) => (error instanceof Error ? error.message : String(error)));

        expect(rejection).toBe(message);
        expect(requests).toHaveLength(0);
      }
    );
  }
);
