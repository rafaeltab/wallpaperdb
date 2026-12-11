import { expect, it } from 'vitest';
import type { QuotaFacts } from '../src/index.js';
import { graphqlHeaders, repositoryResponse } from './fixtures/repository-response.js';
import { gitHubAt, json, withGitHubStub } from './helpers/github-stub.js';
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
  'fails as a whole when a GraphQL response carries an error',
  drivenAdapterIntegrationTests,
  async () => {
    const notFound = {
      data: { repository: null, rateLimit: { cost: 1 } },
      errors: [
        {
          type: 'NOT_FOUND',
          path: ['repository'],
          locations: [{ line: 2, column: 3 }],
          message: "Could not resolve to a Repository with the name 'octo-org/demo'.",
        },
      ],
    };
    await withGitHubStub(
      () => json(notFound, graphqlHeaders),
      async ({ github }) => {
        const result = await github.readRepository();

        expect(result).toEqual({
          ok: false,
          failure: {
            kind: 'unclassified',
            status: 200,
            message: "Could not resolve to a Repository with the name 'octo-org/demo'.",
          },
          quota: { ...graphqlQuota, graphqlCost: 1 },
          scopes,
        });
      }
    );
  }
);

it(
  'reports the quota facts and retry-after of a refused request',
  drivenAdapterIntegrationTests,
  async () => {
    const refusal = {
      message: 'You have exceeded a secondary rate limit.',
      documentation_url: 'https://docs.github.com/rest/overview/rate-limits-for-the-rest-api',
    };
    const headers = {
      'retry-after': '60',
      'x-oauth-scopes': '',
      'x-ratelimit-limit': '5000',
      'x-ratelimit-remaining': '4990',
      'x-ratelimit-reset': '1767229200',
      'x-ratelimit-resource': 'core',
      'x-ratelimit-used': '10',
    };
    await withGitHubStub(
      () => json(refusal, headers, 403),
      async ({ github }) => {
        const [rest, graphql] = [await github.readRateLimit(), await github.readRepository()];

        const expected = {
          ok: false,
          failure: {
            kind: 'unclassified',
            status: 403,
            message: 'You have exceeded a secondary rate limit.',
          },
          quota: {
            resource: 'core',
            limit: 5000,
            remaining: 4990,
            used: 10,
            resetAt: '2026-01-01T01:00:00.000Z',
            retryAfterSeconds: 60,
            graphqlCost: null,
          },
          scopes: [],
        };
        expect(rest).toEqual(expected);
        expect(graphql).toEqual(expected);
      }
    );
  }
);

it(
  'describes a refused request that has no GitHub error body by its status',
  drivenAdapterIntegrationTests,
  async () => {
    await withGitHubStub(
      () => ({ status: 502, body: 'Bad Gateway' }),
      async ({ github }) => {
        const result = await github.readRateLimit();

        expect(result).toEqual({
          ok: false,
          failure: { kind: 'unclassified', status: 502, message: 'GitHub answered HTTP 502' },
          quota: noQuota,
          scopes: null,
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

it(
  'reports a failure without quota facts when GitHub cannot be reached',
  drivenAdapterIntegrationTests,
  async () => {
    let closedBaseUrl = '';
    await withGitHubStub(
      () => 'hang',
      async ({ baseUrl }) => {
        closedBaseUrl = baseUrl;
      }
    );

    const result = await gitHubAt(closedBaseUrl).readRateLimit();

    expect(result).toEqual({
      ok: false,
      failure: {
        kind: 'unclassified',
        status: null,
        message: expect.stringContaining('fetch failed'),
      },
      quota: noQuota,
      scopes: null,
    });
  }
);
