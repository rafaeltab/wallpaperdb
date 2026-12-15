import { expect, it } from 'vitest';
import type { GitHub } from '../src/index.js';
import { connection } from './fixtures/issue-response.js';
import { monalisa, reviewRequestNode } from './fixtures/pull-request-response.js';
import { graphqlHeaders } from './fixtures/repository-response.js';
import { json, withGitHubStub } from './helpers/github-stub.js';
import { drivenAdapterIntegrationTests } from './helpers/tags.js';

const answer = (repository: Record<string, unknown>, errors?: readonly unknown[]) =>
  json({ data: { repository, rateLimit: { cost: 1 } }, ...(errors && { errors }) }, graphqlHeaders);

const missing = (alias: string) => ({
  type: 'NOT_FOUND',
  message: 'Could not resolve.',
  path: ['repository', alias],
});

const oid = 'b'.repeat(40);

it(
  'asks GitHub only for the chosen fields and the fragments and variables they use',
  drivenAdapterIntegrationTests,
  async () => {
    await withGitHubStub(
      () => answer({ issue0: { number: 42, state: 'OPEN' }, pullRequest0: { number: 7 } }),
      async ({ github, requests }) => {
        const result = await github.selectIssuesAndPullRequests(
          {
            issues: { numbers: [42], fields: ['state', 'number'] },
            pullRequests: { numbers: [7], fields: ['number'] },
          },
          { projectFields: ['Status'] }
        );

        const { query, variables } = JSON.parse(requests[0].body);
        expect(
          query
        ).toBe(`query SelectIssuesAndPullRequests($owner: String!, $name: String!, $issue0: Int!, $pullRequest0: Int!) {
  repository(owner: $owner, name: $name) {
    issue0: issue(number: $issue0) {
      ...IssueFields
    }
    pullRequest0: pullRequest(number: $pullRequest0) {
      ...PullRequestFields
    }
  }
  rateLimit {
    cost
  }
}

fragment IssueFields on Issue {
  number
  state
}

fragment PullRequestFields on PullRequest {
  number
}`);
        expect(variables).toEqual({ owner: 'octo-org', name: 'demo', issue0: 42, pullRequest0: 7 });
        expect(result).toMatchObject({
          ok: true,
          value: {
            issues: [{ number: 42, ok: true, item: { number: 42, state: 'OPEN' } }],
            pullRequests: [{ number: 7, ok: true, item: { number: 7 } }],
          },
          quota: { graphqlCost: 1 },
        });
      }
    );
  }
);

it(
  'reports an item that is missing or cannot be read beside the items that can',
  drivenAdapterIntegrationTests,
  async () => {
    await withGitHubStub(
      () =>
        answer(
          {
            issue0: { number: 1, labels: connection([], true) },
            issue1: { number: 2, labels: connection([]) },
            issue2: null,
            issue3: { number: 'four', labels: connection([]) },
          },
          [missing('issue2')]
        ),
      async ({ github }) => {
        const result = await github.selectIssuesAndPullRequests({
          issues: { numbers: [1, 2, 3, 4], fields: ['number', 'labels'] },
        });

        expect(result).toMatchObject({
          ok: true,
          value: {
            issues: [
              {
                number: 1,
                ok: false,
                failure: {
                  kind: 'incomplete-read',
                  message: 'labels: GitHub holds more entries than it returned',
                },
              },
              { number: 2, ok: true, item: { number: 2, labels: [] } },
              {
                number: 3,
                ok: false,
                failure: {
                  kind: 'not-found',
                  status: 200,
                  message: 'The repository has no issue 3.',
                },
              },
              {
                number: 4,
                ok: false,
                failure: {
                  kind: 'malformed-response',
                  message: 'number: Expected number, received string',
                },
              },
            ],
            pullRequests: [],
          },
        });
      }
    );
  }
);

it(
  'fails as a whole when GitHub reports an error other than a missing item',
  drivenAdapterIntegrationTests,
  async () => {
    const forbidden = { ...missing('issue0'), type: 'FORBIDDEN' };
    await withGitHubStub(
      () => answer({ issue0: null }, [forbidden]),
      async ({ github }) => {
        const result = await github.selectIssuesAndPullRequests({
          issues: { numbers: [1], fields: ['number'] },
        });

        expect(result).toMatchObject({ ok: false, failure: { kind: 'graphql-errors' } });
      }
    );
  }
);

it(
  'reports a requested team by its kind only, without asking for what needs organization access',
  drivenAdapterIntegrationTests,
  async () => {
    const requested = [monalisa, { __typename: 'Team' }, null];
    await withGitHubStub(
      () =>
        answer({
          pullRequest0: { reviewRequests: connection(requested.map(reviewRequestNode)) },
        }),
      async ({ github, requests }) => {
        const result = await github.selectIssuesAndPullRequests({
          pullRequests: { numbers: [7], fields: ['reviewRequests'] },
        });

        expect(JSON.parse(requests[0].body).query).not.toContain('Team');
        expect(result).toMatchObject({
          ok: true,
          value: {
            pullRequests: [
              {
                ok: true,
                item: {
                  reviewRequests: requested.map((requestedReviewer) => ({ requestedReviewer })),
                },
              },
            ],
          },
        });
      }
    );
  }
);

it(
  'reports reviews and checks with the states GitHub names, also ones it adds later',
  drivenAdapterIntegrationTests,
  async () => {
    const reviews = [
      {
        author: monalisa,
        commit: { oid },
        state: 'APPROVED',
        submittedAt: '2026-01-01T00:00:00Z',
      },
    ];
    const contexts = [
      {
        __typename: 'CheckRun',
        completedAt: null,
        conclusion: 'A_NEW_CONCLUSION',
        detailsUrl: null,
        id: 'CR_1',
        name: 'build',
        startedAt: null,
        status: 'A_NEW_STATUS',
      },
      {
        __typename: 'StatusContext',
        context: 'deploy',
        id: 'SC_1',
        state: 'A_NEW_STATE',
        targetUrl: null,
      },
    ];
    const rollup = { commit: { oid }, state: 'A_NEW_STATE' };
    await withGitHubStub(
      () =>
        answer({
          pullRequest0: {
            reviews: connection(reviews),
            statusCheckRollup: { ...rollup, contexts: connection(contexts) },
          },
        }),
      async ({ github }) => {
        const result = await github.selectIssuesAndPullRequests({
          pullRequests: { numbers: [7], fields: ['reviews', 'statusCheckRollup'] },
        });

        expect(result).toMatchObject({
          ok: true,
          value: {
            pullRequests: [
              {
                number: 7,
                ok: true,
                item: { reviews, statusCheckRollup: { ...rollup, contexts } },
              },
            ],
          },
        });
      }
    );
  }
);

it(
  'reads the named Project fields when Project items are chosen',
  drivenAdapterIntegrationTests,
  async () => {
    await withGitHubStub(
      () => answer({ issue0: { projectItems: connection([]) } }),
      async ({ github, requests }) => {
        const result = await github.selectIssuesAndPullRequests(
          { issues: { numbers: [42], fields: ['projectItems'] } },
          { projectFields: ['Status', 'Size'] }
        );

        const { query, variables } = JSON.parse(requests[0].body);
        expect(variables).toMatchObject({ projectField0: 'Status', projectField1: 'Size' });
        expect(query).toContain('projectField1: fieldValueByName(name: $projectField1)');
        expect(result).toMatchObject({
          ok: true,
          value: { issues: [{ number: 42, ok: true, item: { projectItems: [] } }] },
        });
      }
    );
  }
);

it(
  'reads the named branches and the default branch in the request that reads the items',
  drivenAdapterIntegrationTests,
  async () => {
    await withGitHubStub(
      () =>
        answer({
          pullRequest0: { number: 7 },
          branch0: { target: { oid } },
          branch1: null,
          branch2: { target: null },
          defaultBranchRef: { name: 'main', target: { oid } },
        }),
      async ({ github, requests }) => {
        const result = await github.selectIssuesAndPullRequests({
          pullRequests: { numbers: [7], fields: ['number'] },
          branches: ['release', 'gone', 'empty'],
          defaultBranch: true,
        });

        const { query, variables } = JSON.parse(requests[0].body);
        expect(requests).toHaveLength(1);
        expect(query).toContain('branch1: ref(qualifiedName: $branch1) {');
        expect(variables).toMatchObject({
          branch0: 'refs/heads/release',
          branch1: 'refs/heads/gone',
          branch2: 'refs/heads/empty',
        });
        expect(result).toMatchObject({
          ok: true,
          value: {
            branches: [
              { name: 'release', oid },
              { name: 'gone', oid: null },
              { name: 'empty', oid: null },
            ],
            defaultBranch: { name: 'main', oid },
          },
        });
      }
    );
  }
);

it(
  'reports the latest base-ref events of a chosen pull request and whether it has earlier ones',
  drivenAdapterIntegrationTests,
  async () => {
    const events = [
      { __typename: 'BaseRefChangedEvent' },
      null,
      { __typename: 'BaseRefDeletedEvent', baseRefName: null },
      {
        __typename: 'BaseRefForcePushedEvent',
        beforeCommit: { oid },
        ref: { name: 'main', prefix: 'refs/heads/' },
      },
      { __typename: 'BaseRefForcePushedEvent', beforeCommit: null, ref: null },
    ];
    await withGitHubStub(
      () =>
        answer({
          pullRequest0: {
            latestBaseRefEvents: { nodes: events, pageInfo: { hasPreviousPage: true } },
          },
        }),
      async ({ github, requests }) => {
        const result = await github.selectIssuesAndPullRequests({
          pullRequests: { numbers: [7], fields: ['latestBaseRefEvents'] },
        });

        expect(JSON.parse(requests[0].body).query).toContain('last: 100');
        expect(result).toMatchObject({
          ok: true,
          value: {
            pullRequests: [
              { ok: true, item: { latestBaseRefEvents: { events, hasEarlier: true } } },
            ],
            branches: [],
            defaultBranch: null,
          },
        });
      }
    );
  }
);

it.each<[string, (github: GitHub) => Promise<unknown>, string]>([
  [
    'an empty branch name',
    (github) =>
      github.selectIssuesAndPullRequests({
        issues: { numbers: [1], fields: ['number'] },
        branches: [''],
      }),
    'A branch name is not empty.',
  ],
  [
    'no field of the pull requests it lists',
    (github) => github.selectPullRequests({ fields: [] }),
    'Selecting pull requests needs at least one field.',
  ],
  [
    'no number',
    (github) => github.selectIssuesAndPullRequests({ issues: { numbers: [], fields: ['number'] } }),
    'Reading issues and pull requests needs at least one number.',
  ],
  [
    'no issue field',
    (github) => github.selectIssuesAndPullRequests({ issues: { numbers: [1], fields: [] } }),
    'Selecting issues needs at least one field.',
  ],
  [
    'no pull request field',
    (github) => github.selectIssuesAndPullRequests({ pullRequests: { numbers: [1], fields: [] } }),
    'Selecting pull requests needs at least one field.',
  ],
])(
  'rejects a selection with %s before calling GitHub',
  drivenAdapterIntegrationTests,
  async (_, select, message) => {
    await withGitHubStub(
      () => 'drop',
      async ({ github, requests }) => {
        await expect(select(github)).rejects.toThrow(new RangeError(message));
        expect(requests).toEqual([]);
      }
    );
  }
);
