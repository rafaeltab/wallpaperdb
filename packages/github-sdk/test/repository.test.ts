import { expect, it } from 'vitest';
import { graphqlHeaders, repositoryResponse } from './fixtures/repository-response.js';
import { json, withGitHubStub } from './helpers/github-stub.js';
import { drivenAdapterIntegrationTests } from './helpers/tags.js';

it(
  'reads the repository with every field GitHub answered',
  drivenAdapterIntegrationTests,
  async () => {
    await withGitHubStub(
      () => json(repositoryResponse, graphqlHeaders),
      async ({ github }) => {
        const result = await github.readRepository();

        expect(result).toEqual({
          ok: true,
          value: repositoryResponse.data.repository,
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
        });
      }
    );
  }
);

it(
  'exposes the visibility, viewer permissions and default branch tip',
  drivenAdapterIntegrationTests,
  async () => {
    await withGitHubStub(
      () => json(repositoryResponse, graphqlHeaders),
      async ({ github }) => {
        const result = await github.readRepository();

        expect(result).toMatchObject({
          ok: true,
          value: {
            visibility: 'PUBLIC',
            isPrivate: false,
            viewerPermission: 'WRITE',
            viewerCanAdminister: false,
            defaultBranchRef: {
              name: 'main',
              target: { oid: '13eeebf5901aa6d78844240d6f3f6784cf9c5fd7' },
            },
          },
        });
      }
    );
  }
);

it('reads a repository that has no default branch yet', drivenAdapterIntegrationTests, async () => {
  const empty = {
    data: {
      ...repositoryResponse.data,
      repository: {
        ...repositoryResponse.data.repository,
        defaultBranchRef: null,
        isEmpty: true,
        pushedAt: null,
      },
    },
  };
  await withGitHubStub(
    () => json(empty, graphqlHeaders),
    async ({ github }) => {
      const result = await github.readRepository();

      expect(result).toMatchObject({
        ok: true,
        value: { defaultBranchRef: null, isEmpty: true, pushedAt: null },
      });
    }
  );
});

it(
  'asks GraphQL for the configured repository and its query cost',
  drivenAdapterIntegrationTests,
  async () => {
    await withGitHubStub(
      () => json(repositoryResponse, graphqlHeaders),
      async ({ github, requests }) => {
        await github.readRepository();

        expect(requests).toHaveLength(1);
        expect(requests[0]).toMatchObject({
          method: 'POST',
          path: '/graphql',
          headers: {
            authorization: 'Bearer stub-token',
            'content-type': 'application/json',
          },
        });
        const body = JSON.parse(requests[0].body);
        expect(body.variables).toEqual({ owner: 'octo-org', name: 'demo' });
        expect(body.query).toMatch(/^query ReadRepository\(\$owner: String!, \$name: String!\)/);
        expect(body.query).toMatch(/rateLimit \{\s+cost\s+\}/);
      }
    );
  }
);
