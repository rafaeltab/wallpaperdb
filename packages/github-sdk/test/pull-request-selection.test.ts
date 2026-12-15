import { expect, it } from 'vitest';
import { connection } from './fixtures/issue-response.js';
import { graphqlHeaders } from './fixtures/repository-response.js';
import { json, withGitHubStub } from './helpers/github-stub.js';
import { drivenAdapterIntegrationTests } from './helpers/tags.js';

const page = (nodes: readonly unknown[], endCursor: string | null = null) =>
  json(
    {
      data: {
        repository: {
          pullRequests: {
            totalCount: 3,
            nodes,
            pageInfo: { hasNextPage: endCursor !== null, endCursor },
          },
        },
        rateLimit: { cost: 1 },
      },
    },
    graphqlHeaders
  );

it(
  'lists the chosen fields of the matching pull requests, newest first',
  drivenAdapterIntegrationTests,
  async () => {
    const pages = [page([{ number: 9 }, { number: 8 }], 'cursor-2'), page([{ number: 7 }])];
    await withGitHubStub(
      () => pages.shift() ?? 'drop',
      async ({ github, requests }) => {
        const result = await github.selectPullRequests({
          fields: ['number'],
          head: 'use-the-sdk',
          base: 'main',
          states: ['OPEN'],
          pageSize: 2,
        });

        const { query, variables } = JSON.parse(requests[0].body);
        expect(query).toContain('orderBy: { field: CREATED_AT, direction: DESC }');
        expect(query).toMatch(/fragment PullRequestFields on PullRequest \{\n {2}number\n\}$/);
        expect(variables).toEqual({
          owner: 'octo-org',
          name: 'demo',
          first: 2,
          after: null,
          states: ['OPEN'],
          head: 'use-the-sdk',
          base: 'main',
        });
        expect(result).toMatchObject({
          ok: true,
          value: { pullRequests: [{ number: 9 }, { number: 8 }, { number: 7 }], totalCount: 3 },
          quota: { graphqlCost: 2 },
        });
      }
    );
  }
);

it(
  'stops at the limit and asks for every state, head and base when none is named',
  drivenAdapterIntegrationTests,
  async () => {
    await withGitHubStub(
      () => page([{ number: 9 }], 'cursor-1'),
      async ({ github, requests }) => {
        const result = await github.selectPullRequests({ fields: ['number'], limit: 1 });

        expect(requests.map(({ body }) => JSON.parse(body).variables)).toMatchObject([
          { first: 1, states: null, head: null, base: null },
        ]);
        expect(result).toMatchObject({
          ok: true,
          value: { pullRequests: [{ number: 9 }], totalCount: 3 },
        });
      }
    );
  }
);

it(
  'fails as a whole when GitHub holds more of a chosen list than it returned',
  drivenAdapterIntegrationTests,
  async () => {
    await withGitHubStub(
      () => page([{ labels: connection([]) }, { labels: connection([], true) }]),
      async ({ github }) => {
        const result = await github.selectPullRequests({ fields: ['labels'] });

        expect(result).toMatchObject({
          ok: false,
          failure: {
            kind: 'incomplete-read',
            message:
              'repository.pullRequests.nodes.1.labels: GitHub holds more entries than it returned',
          },
        });
      }
    );
  }
);
