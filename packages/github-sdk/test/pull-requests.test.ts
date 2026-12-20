import { expect, it } from 'vitest';
import { issue, issueNode } from './fixtures/issue-response.js';
import {
  monalisa,
  pullRequest,
  pullRequestConnections,
  pullRequestNode,
  pullRequestResponse,
  reviewRequestNode,
} from './fixtures/pull-request-response.js';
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

const notFound = (alias: string, kind: string, number: number) => ({
  type: 'NOT_FOUND',
  path: ['repository', alias],
  locations: [{ line: 3, column: 5 }],
  message: `Could not resolve to ${kind} with the number of ${number}.`,
});

function batchResponse(nodes: Readonly<Record<string, unknown>>, errors?: readonly unknown[]) {
  return {
    data: { repository: nodes, rateLimit: { cost: 1 } },
    ...(errors ? { errors } : {}),
  };
}

const describeRejection = (error: unknown) =>
  error instanceof Error ? `${error.name}: ${error.message}` : String(error);

it(
  'reads a pull request with every field GitHub answered and each connection as a complete list',
  drivenAdapterIntegrationTests,
  async () => {
    await withGitHubStub(
      () => json(pullRequestResponse(pullRequestNode(pullRequest)), graphqlHeaders),
      async ({ github }) => {
        const result = await github.readPullRequest(45);

        expect(result).toEqual({ ok: true, value: pullRequest, ...graphqlFacts });
      }
    );
  }
);

it(
  'asks for the numbered pull request of the configured repository',
  drivenAdapterIntegrationTests,
  async () => {
    await withGitHubStub(
      () => json(pullRequestResponse(pullRequestNode(pullRequest)), graphqlHeaders),
      async ({ github, requests }) => {
        await github.readPullRequest(45);

        expect(requests).toHaveLength(1);
        expect(requests[0]).toMatchObject({ method: 'POST', path: '/graphql' });
        expect(JSON.parse(requests[0].body)).toEqual({
          query: expect.stringMatching(/^query ReadPullRequest\(/),
          variables: { owner: 'octo-org', name: 'demo', number: 45 },
        });
      }
    );
  }
);

const bot = {
  __typename: 'Bot',
  avatarUrl: 'https://avatars.githubusercontent.com/in/29110?v=4',
  id: 'BOT_kgDOA1',
  login: 'dependabot',
  resourcePath: '/apps/dependabot',
  url: 'https://github.com/apps/dependabot',
};
const mannequin = { ...monalisa, __typename: 'Mannequin', id: 'MA_kgDOA1', name: null };
const team = {
  __typename: 'Team',
  combinedSlug: 'octo-org/sdk-reviewers',
  id: 'T_kwDOA1',
  resourcePath: '/orgs/octo-org/teams/sdk-reviewers',
  slug: 'sdk-reviewers',
  url: 'https://github.com/orgs/octo-org/teams/sdk-reviewers',
};

it.each([
  ['a user', monalisa, monalisa],
  ['a bot', bot, bot],
  ['a mannequin', mannequin, mannequin],
  ['a team', { ...team, teamName: 'SDK reviewers' }, { ...team, name: 'SDK reviewers' }],
  ['of a kind whose fields are not read', { __typename: 'EnterpriseTeam' }, undefined],
  ['no longer there', null, null],
])(
  'reads a review request whose reviewer is %s',
  drivenAdapterIntegrationTests,
  async (_kind, answered, reported) => {
    const node = pullRequestNode(pullRequest, { reviewRequests: [reviewRequestNode(answered)] });

    await withGitHubStub(
      () => json(pullRequestResponse(node), graphqlHeaders),
      async ({ github }) => {
        const result = await github.readPullRequest(45);

        expect(result).toEqual({
          ok: true,
          value: {
            ...pullRequest,
            reviewRequests: [reviewRequestNode(reported === undefined ? answered : reported)],
          },
          ...graphqlFacts,
        });
      }
    );
  }
);

it(
  'reads a review by an author that has no name, such as a bot, without one',
  drivenAdapterIntegrationTests,
  async () => {
    const [submitted] = pullRequest.reviews;
    const node = {
      ...pullRequestNode(pullRequest),
      reviews: {
        nodes: [
          { ...submitted, author: bot },
          { ...submitted, author: null },
        ],
        pageInfo: { hasNextPage: false },
      },
    };

    await withGitHubStub(
      () => json(pullRequestResponse(node), graphqlHeaders),
      async ({ github }) => {
        const result = await github.readPullRequest(45);

        expect(result).toMatchObject({
          ok: true,
          value: { reviews: [{ author: { ...bot, name: null } }, { author: null }] },
        });
      }
    );
  }
);

it.each([
  ['a user without a login', { ...monalisa, login: undefined }],
  ['a team without its name', team],
])(
  'fails as malformed when a requested reviewer is %s',
  drivenAdapterIntegrationTests,
  async (_kind, answered) => {
    const node = pullRequestNode(pullRequest, { reviewRequests: [reviewRequestNode(answered)] });

    await withGitHubStub(
      () => json(pullRequestResponse(node), graphqlHeaders),
      async ({ github }) => {
        const result = await github.readPullRequest(45);

        expect(result).toMatchObject({ ok: false, failure: { kind: 'malformed-response' } });
      }
    );
  }
);

it(
  'reads a base-ref event of a kind it did not ask for as a malformed response',
  drivenAdapterIntegrationTests,
  async () => {
    const node = {
      ...pullRequestNode(pullRequest),
      timelineItems: { nodes: [{ __typename: 'MergedEvent' }], pageInfo: { hasNextPage: false } },
    };

    await withGitHubStub(
      () => json(pullRequestResponse(node), graphqlHeaders),
      async ({ github }) => {
        const result = await github.readPullRequest(45);

        expect(result).toMatchObject({ ok: false, failure: { kind: 'malformed-response' } });
      }
    );
  }
);

it.each(pullRequestConnections)(
  'fails as a whole when GitHub holds more %s than it returned',
  drivenAdapterIntegrationTests,
  async (truncated) => {
    await withGitHubStub(
      () => json(pullRequestResponse(pullRequestNode(pullRequest, { truncated })), graphqlHeaders),
      async ({ github }) => {
        const result = await github.readPullRequest(45);

        expect(result).toEqual({
          ok: false,
          failure: {
            kind: 'incomplete-read',
            message: `repository.pullRequest.${truncated}: GitHub holds more entries than it returned`,
          },
          ...graphqlFacts,
        });
      }
    );
  }
);

it(
  'reports a pull request GitHub does not have as not found',
  drivenAdapterIntegrationTests,
  async () => {
    const error = notFound('pullRequest', 'a PullRequest', 45);

    await withGitHubStub(
      () =>
        json(
          { data: { repository: { pullRequest: null }, rateLimit: { cost: 1 } }, errors: [error] },
          graphqlHeaders
        ),
      async ({ github }) => {
        const result = await github.readPullRequest(45);

        expect(result).toEqual({
          ok: false,
          failure: {
            kind: 'not-found',
            status: 200,
            message: 'The repository has no pull request 45.',
          },
          ...graphqlFacts,
        });
      }
    );
  }
);

it.each([0, -1, 1.5, Number.NaN, Number.MAX_SAFE_INTEGER + 1])(
  'rejects %s as a pull request number without calling GitHub',
  drivenAdapterIntegrationTests,
  async (number) => {
    await withGitHubStub(
      () => json(pullRequestResponse(pullRequestNode(pullRequest)), graphqlHeaders),
      async ({ github, requests }) => {
        const rejection = await github.readPullRequest(number).catch(describeRejection);

        expect(rejection).toBe(
          `RangeError: A pull request number is a positive integer, not ${number}.`
        );
        expect(requests).toHaveLength(0);
      }
    );
  }
);

it(
  'reads many pull requests in one request and reports them in the order asked',
  drivenAdapterIntegrationTests,
  async () => {
    const other = { ...pullRequest, number: 46, title: 'Use the SDK for pull request reads' };
    const answer = batchResponse({
      pullRequest0: pullRequestNode(other),
      pullRequest1: pullRequestNode(pullRequest),
    });

    await withGitHubStub(
      () => json(answer, graphqlHeaders),
      async ({ github, requests }) => {
        const result = await github.readPullRequests([46, 45]);

        expect(result).toEqual({
          ok: true,
          value: [
            { number: 46, pullRequest: other },
            { number: 45, pullRequest },
          ],
          ...graphqlFacts,
        });
        expect(requests).toHaveLength(1);
        expect(JSON.parse(requests[0].body)).toEqual({
          query: expect.stringMatching(/^query ReadPullRequests\(/),
          variables: { owner: 'octo-org', name: 'demo', pullRequest0: 46, pullRequest1: 45 },
        });
      }
    );
  }
);

it(
  'reports a pull request GitHub does not have for its number without hiding the others',
  drivenAdapterIntegrationTests,
  async () => {
    const answer = batchResponse(
      { pullRequest0: null, pullRequest1: pullRequestNode(pullRequest) },
      [notFound('pullRequest0', 'a PullRequest', 999)]
    );

    await withGitHubStub(
      () => json(answer, graphqlHeaders),
      async ({ github }) => {
        const result = await github.readPullRequests([999, 45]);

        expect(result).toEqual({
          ok: true,
          value: [
            { number: 999, pullRequest: null },
            { number: 45, pullRequest },
          ],
          ...graphqlFacts,
        });
      }
    );
  }
);

it(
  'reads issues and pull requests together in one request',
  drivenAdapterIntegrationTests,
  async () => {
    const answer = batchResponse({
      issue0: issueNode(issue),
      pullRequest0: pullRequestNode(pullRequest),
    });

    await withGitHubStub(
      () => json(answer, graphqlHeaders),
      async ({ github, requests }) => {
        const result = await github.readIssuesAndPullRequests({ issues: [42], pullRequests: [45] });

        expect(result).toEqual({
          ok: true,
          value: {
            issues: [{ number: 42, issue }],
            pullRequests: [{ number: 45, pullRequest }],
          },
          ...graphqlFacts,
        });
        expect(requests).toHaveLength(1);
        const { query, variables } = JSON.parse(requests[0].body);
        expect(variables).toEqual({
          owner: 'octo-org',
          name: 'demo',
          issue0: 42,
          pullRequest0: 45,
        });
        expect(query).toMatch(/^query ReadIssuesAndPullRequests\(/);
        expect(query).toContain('issue0: issue(number: $issue0)');
        expect(query).toContain('pullRequest0: pullRequest(number: $pullRequest0)');
      }
    );
  }
);

it(
  'defines each fragment once in a request for issues and pull requests',
  drivenAdapterIntegrationTests,
  async () => {
    const answer = batchResponse({
      issue0: issueNode(issue),
      pullRequest0: pullRequestNode(pullRequest),
    });

    await withGitHubStub(
      () => json(answer, graphqlHeaders),
      async ({ github, requests }) => {
        await github.readIssuesAndPullRequests({ issues: [42], pullRequests: [45] });

        const { query } = JSON.parse(requests[0].body) as { query: string };
        const defined = [...query.matchAll(/^fragment (\w+) /gm)].map(([, name]) => name);
        expect(defined.sort()).toEqual([
          'ActorFields',
          'CommitFields',
          'IssueFields',
          'IssueReferenceFields',
          'PullRequestFields',
          'PullRequestReferenceFields',
          'RefFields',
        ]);
      }
    );
  }
);

it(
  'reports a missing issue and a missing pull request each for its own number',
  drivenAdapterIntegrationTests,
  async () => {
    const answer = batchResponse(
      {
        issue0: null,
        issue1: issueNode(issue),
        pullRequest0: pullRequestNode(pullRequest),
        pullRequest1: null,
      },
      [notFound('issue0', 'an Issue', 45), notFound('pullRequest1', 'a PullRequest', 42)]
    );

    await withGitHubStub(
      () => json(answer, graphqlHeaders),
      async ({ github }) => {
        const result = await github.readIssuesAndPullRequests({
          issues: [45, 42],
          pullRequests: [45, 42],
        });

        expect(result).toEqual({
          ok: true,
          value: {
            issues: [
              { number: 45, issue: null },
              { number: 42, issue },
            ],
            pullRequests: [
              { number: 45, pullRequest },
              { number: 42, pullRequest: null },
            ],
          },
          ...graphqlFacts,
        });
      }
    );
  }
);

it(
  'reads the named Project fields of the issues in a request for issues and pull requests',
  drivenAdapterIntegrationTests,
  async () => {
    const answer = batchResponse({
      issue0: issueNode(issue),
      pullRequest0: pullRequestNode(pullRequest),
    });

    await withGitHubStub(
      () => json(answer, graphqlHeaders),
      async ({ github, requests }) => {
        await github.readIssuesAndPullRequests(
          { issues: [42], pullRequests: [45] },
          { projectFields: ['Status'] }
        );

        expect(JSON.parse(requests[0].body).variables).toEqual({
          owner: 'octo-org',
          name: 'demo',
          issue0: 42,
          pullRequest0: 45,
          projectField0: 'Status',
        });
      }
    );
  }
);

it(
  'names no Project field in a request that reads pull requests only',
  drivenAdapterIntegrationTests,
  async () => {
    const answer = batchResponse({ pullRequest0: pullRequestNode(pullRequest) });

    await withGitHubStub(
      () => json(answer, graphqlHeaders),
      async ({ github, requests }) => {
        const result = await github.readIssuesAndPullRequests(
          { pullRequests: [45] },
          { projectFields: ['Status'] }
        );

        expect(result).toMatchObject({
          ok: true,
          value: { issues: [], pullRequests: [{ number: 45, pullRequest }] },
        });
        const { query, variables } = JSON.parse(requests[0].body);
        expect(variables).toEqual({ owner: 'octo-org', name: 'demo', pullRequest0: 45 });
        expect(query).not.toContain('IssueFields');
      }
    );
  }
);

it.each([
  [
    'GitHub reports another error beside a missing pull request',
    batchResponse({ issue0: issueNode(issue), pullRequest0: null }, [
      notFound('pullRequest0', 'a PullRequest', 999),
      { type: 'FORBIDDEN', path: ['repository', 'issue0', 'labels'], message: 'Not allowed.' },
    ]),
    'graphql-errors',
  ],
  [
    'a pull request was not returned completely',
    batchResponse({
      issue0: issueNode(issue),
      pullRequest0: pullRequestNode(pullRequest, { truncated: 'reviews' }),
    }),
    'incomplete-read',
  ],
  [
    'GitHub leaves an asked pull request out',
    batchResponse({ issue0: issueNode(issue) }),
    'malformed-response',
  ],
])(
  'fails a read of issues and pull requests as a whole when %s',
  drivenAdapterIntegrationTests,
  async (_reason, answer, kind) => {
    await withGitHubStub(
      () => json(answer, graphqlHeaders),
      async ({ github }) => {
        const result = await github.readIssuesAndPullRequests({
          issues: [42],
          pullRequests: [999],
        });

        expect(result).toMatchObject({ ok: false, failure: { kind } });
        expect(result).not.toHaveProperty('value');
      }
    );
  }
);

it.each([
  [
    'no number',
    () => [] as number[],
    'Reading pull requests needs at least one pull request number.',
  ],
  ['an invalid number', () => [45, 0], 'A pull request number is a positive integer, not 0.'],
])(
  'rejects a read of many pull requests given %s, without calling GitHub',
  drivenAdapterIntegrationTests,
  async (_given, numbers, message) => {
    await withGitHubStub(
      () => json(batchResponse({}), graphqlHeaders),
      async ({ github, requests }) => {
        const rejection = await github.readPullRequests(numbers()).catch(describeRejection);

        expect(rejection).toBe(`RangeError: ${message}`);
        expect(requests).toHaveLength(0);
      }
    );
  }
);

it.each([
  ['no number', {}, 'Reading issues and pull requests needs at least one number.'],
  [
    'an invalid issue number',
    { issues: [0], pullRequests: [45] },
    'An issue number is a positive integer, not 0.',
  ],
  [
    'an invalid pull request number',
    { issues: [42], pullRequests: [-3] },
    'A pull request number is a positive integer, not -3.',
  ],
])(
  'rejects a read of issues and pull requests given %s, without calling GitHub',
  drivenAdapterIntegrationTests,
  async (_given, numbers, message) => {
    await withGitHubStub(
      () => json(batchResponse({}), graphqlHeaders),
      async ({ github, requests }) => {
        const rejection = await github.readIssuesAndPullRequests(numbers).catch(describeRejection);

        expect(rejection).toBe(`RangeError: ${message}`);
        expect(requests).toHaveLength(0);
      }
    );
  }
);
