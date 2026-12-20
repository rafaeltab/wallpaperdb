import { describe, expect, it } from 'vitest';
import { graphqlHeaders, repositoryResponse } from '../fixtures/repository-response.js';
import { json, withGitHubStub } from '../helpers/github-stub.js';
import { drivenAdapterIntegrationTests } from '../helpers/tags.js';

describe('repository', drivenAdapterIntegrationTests, () => {
  it('reads the repository with every field GitHub answered', async () => {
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
  });

  it('exposes the visibility, viewer permissions and default branch tip', async () => {
    const { repository } = repositoryResponse.data;
    const answered = {
      data: {
        ...repositoryResponse.data,
        repository: {
          ...repository,
          visibility: 'PRIVATE',
          isPrivate: true,
          viewerPermission: 'ADMIN',
          viewerCanAdminister: true,
          defaultBranchRef: {
            ...repository.defaultBranchRef,
            name: 'trunk',
            target: { ...repository.defaultBranchRef.target, oid: 'b'.repeat(40) },
          },
        },
      },
    };
    await withGitHubStub(
      () => json(answered, graphqlHeaders),
      async ({ github }) => {
        const result = await github.readRepository();

        expect(result).toMatchObject({
          ok: true,
          value: {
            visibility: 'PRIVATE',
            isPrivate: true,
            viewerPermission: 'ADMIN',
            viewerCanAdminister: true,
            defaultBranchRef: {
              name: 'trunk',
              target: { oid: 'b'.repeat(40) },
            },
          },
        });
      }
    );
  });

  it('reads a repository that has no default branch yet', async () => {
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

  it('asks GraphQL for the configured repository and its query cost', async () => {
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
  });
});
