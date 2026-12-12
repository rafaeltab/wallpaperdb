import { expect, it } from 'vitest';
import {
  pullRequest,
  pullRequestNode,
  pullRequestResponse,
  rollupNode,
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

const withRollup = (statusCheckRollup: unknown) => ({
  ...pullRequestNode(pullRequest),
  statusCheckRollup,
});

it(
  'reads the check runs and status contexts of a pull request’s head commit with every field',
  drivenAdapterIntegrationTests,
  async () => {
    await withGitHubStub(
      () => json(pullRequestResponse(pullRequestNode(pullRequest)), graphqlHeaders),
      async ({ github }) => {
        const result = await github.readPullRequest(45);

        expect(result.ok && result.value.statusCheckRollup).toEqual({
          commit: {
            abbreviatedOid: '1111111',
            commitResourcePath: '/octo-org/demo/commit/1111111111111111111111111111111111111111',
            commitUrl:
              'https://github.com/octo-org/demo/commit/1111111111111111111111111111111111111111',
            id: 'C_1111111',
            oid: '1111111111111111111111111111111111111111',
          },
          contexts: [
            {
              __typename: 'CheckRun',
              completedAt: '2026-01-03T00:06:27Z',
              conclusion: 'SUCCESS',
              databaseId: 150329473093,
              detailsUrl:
                'https://github.com/octo-org/demo/actions/runs/48883068884/job/150329473093',
              externalId: '3f0a937f-3844-528d-be38-4a30336266b2',
              id: 'CR_kwDOA1',
              name: 'Build, Lint, and Test',
              permalink:
                'https://github.com/octo-org/demo/actions/runs/48883068884/job/150329473093',
              resourcePath: '/octo-org/demo/runs/150329473093',
              startedAt: '2026-01-03T00:00:01Z',
              status: 'COMPLETED',
              summary: null,
              text: null,
              title: null,
              url: 'https://github.com/octo-org/demo/runs/150329473093',
            },
            {
              __typename: 'CheckRun',
              completedAt: null,
              conclusion: null,
              databaseId: 150333432609,
              detailsUrl: 'https://coverage.example/octo-org/demo/pull/45',
              externalId: null,
              id: 'CR_kwDOA2',
              name: 'coverage/patch',
              permalink: 'https://github.com/octo-org/demo/runs/150333432609',
              resourcePath: '/octo-org/demo/runs/150333432609',
              startedAt: null,
              status: 'QUEUED',
              summary: 'Waiting for the coverage report.',
              text: '## Coverage\n\nNot reported yet.',
              title: 'Coverage is pending',
              url: 'https://github.com/octo-org/demo/runs/150333432609',
            },
            {
              __typename: 'StatusContext',
              avatarUrl: 'https://avatars.githubusercontent.com/oa/1157143?s=40&v=4',
              context: 'ci/deploy',
              createdAt: '2026-01-03T00:07:00Z',
              description: 'Deployed the preview.',
              id: 'SC_kwDOA1',
              state: 'SUCCESS',
              targetUrl: 'https://deploy.example/octo-org/demo/45',
              updatedAt: '2026-01-03T00:07:30Z',
            },
            {
              __typename: 'StatusContext',
              avatarUrl: null,
              context: 'ci/license',
              createdAt: '2026-01-03T00:08:00Z',
              description: null,
              id: 'SC_kwDOA2',
              state: 'EXPECTED',
              targetUrl: null,
              updatedAt: '2026-01-03T00:08:00Z',
            },
          ],
          id: 'SCR_kwDOA1',
          state: 'PENDING',
        });
      }
    );
  }
);

it(
  'reads a pull request whose head commit has no check as having no rollup',
  drivenAdapterIntegrationTests,
  async () => {
    await withGitHubStub(
      () => json(pullRequestResponse(withRollup(null)), graphqlHeaders),
      async ({ github }) => {
        const result = await github.readPullRequest(45);

        expect(result).toEqual({
          ok: true,
          value: { ...pullRequest, statusCheckRollup: null },
          ...graphqlFacts,
        });
      }
    );
  }
);

it(
  'fails as a whole when GitHub holds more check runs and status contexts than it returned',
  drivenAdapterIntegrationTests,
  async () => {
    const truncated = rollupNode(pullRequest.statusCheckRollup?.contexts ?? [], true);

    await withGitHubStub(
      () => json(pullRequestResponse(withRollup(truncated)), graphqlHeaders),
      async ({ github }) => {
        const result = await github.readPullRequest(45);

        expect(result).toEqual({
          ok: false,
          failure: {
            kind: 'incomplete-read',
            message:
              'repository.pullRequest.statusCheckRollup.contexts: GitHub holds more entries than it returned',
          },
          ...graphqlFacts,
        });
      }
    );
  }
);

it.each([
  ['is of a kind the SDK did not ask for', { __typename: 'DeploymentStatus', id: 'DS_kwDOA1' }],
  [
    'is a check run in a state GitHub does not document',
    { ...pullRequest.statusCheckRollup?.contexts[0], status: 'ABANDONED' },
  ],
  [
    'is a status context without its state',
    { ...pullRequest.statusCheckRollup?.contexts[2], state: undefined },
  ],
])(
  'fails as malformed when a context of the rollup %s',
  drivenAdapterIntegrationTests,
  async (_case, context) => {
    await withGitHubStub(
      () => json(pullRequestResponse(withRollup(rollupNode([context]))), graphqlHeaders),
      async ({ github }) => {
        const result = await github.readPullRequest(45);

        expect(result).toMatchObject({ ok: false, failure: { kind: 'malformed-response' } });
      }
    );
  }
);
