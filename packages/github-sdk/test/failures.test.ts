import { expect, it } from 'vitest';
import type { QuotaFacts } from '../src/index.js';
import { graphqlHeaders, repositoryResponse } from './fixtures/repository-response.js';
import { json, withGitHubStub } from './helpers/github-stub.js';
import { drivenAdapterIntegrationTests } from './helpers/tags.js';

const noQuota: QuotaFacts = {
  resource: null,
  limit: null,
  remaining: null,
  used: null,
  resetAt: null,
  retryAfterSeconds: null,
  graphqlCost: null,
};
const graphqlQuota: QuotaFacts = {
  resource: 'graphql',
  limit: 5000,
  remaining: 4962,
  used: 38,
  resetAt: '2026-01-01T00:30:00.000Z',
  retryAfterSeconds: null,
  graphqlCost: null,
};
const scopes = ['gist', 'project', 'read:org', 'repo', 'workflow'];

it(
  'rejects a repository response that misses a field instead of returning a partial value',
  drivenAdapterIntegrationTests,
  async () => {
    const { visibility: _visibility, ...withoutVisibility } = repositoryResponse.data.repository;
    await withGitHubStub(
      () =>
        json({ data: { repository: withoutVisibility, rateLimit: { cost: 1 } } }, graphqlHeaders),
      async ({ github }) => {
        const result = await github.readRepository();

        expect(result).toEqual({
          ok: false,
          failure: { kind: 'malformed-response', message: 'repository.visibility: Required' },
          quota: { ...graphqlQuota, graphqlCost: 1 },
          scopes,
        });
      }
    );
  }
);

it(
  'rejects a repository response whose field has an unknown value',
  drivenAdapterIntegrationTests,
  async () => {
    const unknownPermission = {
      data: {
        repository: { ...repositoryResponse.data.repository, viewerPermission: 'OWNER' },
        rateLimit: { cost: 1 },
      },
    };
    await withGitHubStub(
      () => json(unknownPermission, graphqlHeaders),
      async ({ github }) => {
        const result = await github.readRepository();

        expect(result).toMatchObject({
          ok: false,
          failure: {
            kind: 'malformed-response',
            message: expect.stringContaining('repository.viewerPermission'),
          },
        });
      }
    );
  }
);

it('rejects a rate limit response of the wrong shape', drivenAdapterIntegrationTests, async () => {
  await withGitHubStub(
    () => json({ resources: { core: { limit: '5000' } } }),
    async ({ github }) => {
      const result = await github.readRateLimit();

      expect(result).toMatchObject({ ok: false, failure: { kind: 'malformed-response' } });
    }
  );
});

it(
  'rejects a rate limit reset time that is not a real instant',
  drivenAdapterIntegrationTests,
  async () => {
    const quota = { limit: 1, used: 0, remaining: 1, reset: 8_640_000_000_001 };
    await withGitHubStub(
      () => json({ resources: {}, rate: quota }),
      async ({ github }) => {
        const result = await github.readRateLimit();

        expect(result).toMatchObject({
          ok: false,
          failure: { kind: 'malformed-response', message: 'rate: The reset time is out of range' },
        });
      }
    );
  }
);

it(
  'rejects a successful response whose body is not JSON',
  drivenAdapterIntegrationTests,
  async () => {
    await withGitHubStub(
      () => ({ body: '<html>maintenance</html>' }),
      async ({ github }) => {
        const [rest, graphql] = [await github.readRateLimit(), await github.readRepository()];

        const failure = { kind: 'malformed-response', message: 'The response body is not JSON' };
        expect(rest).toEqual({ ok: false, failure, quota: noQuota, scopes: null });
        expect(graphql).toEqual({ ok: false, failure, quota: noQuota, scopes: null });
      }
    );
  }
);

it(
  'rejects a GraphQL response that is not a GraphQL envelope',
  drivenAdapterIntegrationTests,
  async () => {
    await withGitHubStub(
      () => json({ errors: 'unavailable' }, graphqlHeaders),
      async ({ github }) => {
        const result = await github.readRepository();

        expect(result).toMatchObject({
          ok: false,
          failure: { kind: 'malformed-response', message: expect.stringContaining('errors') },
          quota: graphqlQuota,
        });
      }
    );
  }
);

it(
  'leaves out quota facts that GitHub sent in an unusable form',
  drivenAdapterIntegrationTests,
  async () => {
    const headers = {
      'x-ratelimit-limit': 'many',
      'x-ratelimit-remaining': '-1',
      'x-ratelimit-reset': '99999999999999',
      'x-ratelimit-resource': 'core',
      'x-ratelimit-used': '99999999999999999999',
      'retry-after': 'Wed, 21 Oct 2026 07:28:00 GMT',
    };
    await withGitHubStub(
      () => ({ status: 503, headers, body: '' }),
      async ({ github }) => {
        const result = await github.readRateLimit();

        expect(result.quota).toEqual({ ...noQuota, resource: 'core' });
      }
    );
  }
);
