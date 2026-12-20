import { describe, expect, it } from 'vitest';
import type { QuotaFacts } from '../../src/index.js';
import { graphqlHeaders, repositoryResponse } from '../fixtures/repository-response.js';
import { gitHubAt, json, withGitHubStub } from '../helpers/github-stub.js';
import { drivenAdapterIntegrationTests } from '../helpers/tags.js';

const noQuota: QuotaFacts = {
  resource: null,
  limit: null,
  remaining: null,
  used: null,
  resetAt: null,
  retryAfterSeconds: null,
  graphqlCost: null,
};
const coreHeaders = {
  'x-oauth-scopes': 'repo, project',
  'x-ratelimit-limit': '5000',
  'x-ratelimit-remaining': '4990',
  'x-ratelimit-reset': '1767229200',
  'x-ratelimit-resource': 'core',
  'x-ratelimit-used': '10',
};
const coreQuota: QuotaFacts = {
  resource: 'core',
  limit: 5000,
  remaining: 4990,
  used: 10,
  resetAt: '2026-01-01T01:00:00.000Z',
  retryAfterSeconds: null,
  graphqlCost: null,
};
const exhausted = { 'x-ratelimit-remaining': '0', 'x-ratelimit-used': '5000' };
const graphqlQuota: QuotaFacts = {
  resource: 'graphql',
  limit: 5000,
  remaining: 4962,
  used: 38,
  resetAt: '2026-01-01T00:30:00.000Z',
  retryAfterSeconds: null,
  graphqlCost: null,
};
const graphqlScopes = ['gist', 'project', 'read:org', 'repo', 'workflow'];
const secondaryLimitMessage =
  'You have exceeded a secondary rate limit. Please wait a few minutes before you try again.';
const primaryLimitMessage = 'API rate limit exceeded for user ID 583231.';

const refusal = (message: string) => ({
  message,
  documentation_url: 'https://docs.github.com/rest',
});

describe('failure classification', drivenAdapterIntegrationTests, () => {
  it.each([
    [401, 'Bad credentials', 'authentication'],
    [403, 'Resource not accessible by personal access token', 'permission'],
    [404, 'Not Found', 'not-found'],
    [500, 'Server Error', 'server-error'],
    [503, 'Service Unavailable', 'server-error'],
  ] as const)('classifies an HTTP %i answer (%s) as %s', async (status, message, kind) => {
    await withGitHubStub(
      () => json(refusal(message), coreHeaders, status),
      async ({ github }) => {
        const [rest, graphql] = [await github.readRateLimit(), await github.readRepository()];

        const expected = {
          ok: false,
          failure: { kind, status, message },
          quota: coreQuota,
          scopes: ['repo', 'project'],
        };
        expect(rest).toEqual(expected);
        expect(graphql).toEqual(expected);
      }
    );
  });

  it.each([
    [422, 'Validation Failed'],
    [400, 'Problems parsing JSON'],
    [409, 'Stack is currently being modified'],
    [410, 'Gone'],
  ] as const)(
    'classifies an HTTP %i answer (%s) as a rejected request that lists no errors',
    async (status, message) => {
      await withGitHubStub(
        () => json(refusal(message), coreHeaders, status),
        async ({ github }) => {
          const [rest, graphql] = [await github.readRateLimit(), await github.readRepository()];

          const expected = {
            ok: false,
            failure: { kind: 'validation-rejected', status, message, errors: [] },
            quota: coreQuota,
            scopes: ['repo', 'project'],
          };
          expect(rest).toEqual(expected);
          expect(graphql).toEqual(expected);
        }
      );
    }
  );

  it('reports each error GitHub lists with a rejected request', async () => {
    const rejection = {
      ...refusal('Validation Failed'),
      errors: [
        {
          message: "Proposed base branch 'gone' was not found",
          resource: 'PullRequest',
          field: 'base',
          code: 'invalid',
        },
        { value: [999999], resource: 'Stack', field: 'pull_requests', code: 'missing' },
        'A pull request already exists for octo-org:feature.',
      ],
      status: '422',
    };

    await withGitHubStub(
      () => json(rejection, coreHeaders, 422),
      async ({ github }) => {
        const result = await github.readRateLimit();

        expect(result).toEqual({
          ok: false,
          failure: {
            kind: 'validation-rejected',
            status: 422,
            message: 'Validation Failed',
            errors: [
              {
                resource: 'PullRequest',
                field: 'base',
                code: 'invalid',
                message: "Proposed base branch 'gone' was not found",
                value: null,
              },
              {
                resource: 'Stack',
                field: 'pull_requests',
                code: 'missing',
                message: null,
                value: [999999],
              },
              {
                resource: null,
                field: null,
                code: null,
                message: 'A pull request already exists for octo-org:feature.',
                value: null,
              },
            ],
          },
          quota: coreQuota,
          scopes: ['repo', 'project'],
        });
      }
    );
  });

  it.each([
    ['errors that are not a list', 'Validation Failed'],
    ['an error that is neither text nor an object', [42]],
  ])('reports a rejected request with %s as listing no errors', async (_case, errors) => {
    await withGitHubStub(
      () => json({ ...refusal('Validation Failed'), errors }, coreHeaders, 422),
      async ({ github }) => {
        const result = await github.readRateLimit();

        expect(result).toMatchObject({
          ok: false,
          failure: { kind: 'validation-rejected', message: 'Validation Failed', errors: [] },
        });
      }
    );
  });

  it('describes a refusal that has no GitHub error body by its status', async () => {
    await withGitHubStub(
      () => ({ status: 502, body: '<html>Bad Gateway</html>' }),
      async ({ github }) => {
        const result = await github.readRateLimit();

        expect(result).toEqual({
          ok: false,
          failure: { kind: 'server-error', status: 502, message: 'GitHub answered HTTP 502' },
          quota: noQuota,
          scopes: null,
        });
      }
    );
  });

  it('treats an answer that is neither a success nor an error as malformed', async () => {
    await withGitHubStub(
      () => ({ status: 304, body: '' }),
      async ({ github }) => {
        const result = await github.readRateLimit();

        expect(result).toMatchObject({
          ok: false,
          failure: { kind: 'malformed-response', message: 'GitHub answered HTTP 304' },
        });
      }
    );
  });

  it.each([
    ['a 403', 403],
    ['a 429', 429],
  ])('classifies %s with no quota left as primary quota exhausted', async (_case, status) => {
    await withGitHubStub(
      () => json(refusal(primaryLimitMessage), { ...coreHeaders, ...exhausted }, status),
      async ({ github }) => {
        const result = await github.readRateLimit();

        expect(result).toEqual({
          ok: false,
          failure: { kind: 'primary-quota-exhausted', status, message: primaryLimitMessage },
          quota: { ...coreQuota, remaining: 0, used: 5000 },
          scopes: ['repo', 'project'],
        });
      }
    );
  });

  it('classifies a GraphQL rate-limit error as primary quota exhausted', async () => {
    const limited = { errors: [{ type: 'RATE_LIMITED', message: primaryLimitMessage }] };
    await withGitHubStub(
      () => json(limited, { ...graphqlHeaders, ...exhausted }),
      async ({ github }) => {
        const result = await github.readRepository();

        expect(result).toEqual({
          ok: false,
          failure: { kind: 'primary-quota-exhausted', status: 200, message: primaryLimitMessage },
          quota: { ...graphqlQuota, remaining: 0, used: 5000 },
          scopes: graphqlScopes,
        });
      }
    );
  });

  it('reports the retry-after of a secondary rate limit', async () => {
    await withGitHubStub(
      () => json(refusal(secondaryLimitMessage), { ...coreHeaders, 'retry-after': '60' }, 403),
      async ({ github }) => {
        const [rest, graphql] = [await github.readRateLimit(), await github.readRepository()];

        const expected = {
          ok: false,
          failure: { kind: 'secondary-rate-limit', status: 403, message: secondaryLimitMessage },
          quota: { ...coreQuota, retryAfterSeconds: 60 },
          scopes: ['repo', 'project'],
        };
        expect(rest).toEqual(expected);
        expect(graphql).toEqual(expected);
      }
    );
  });

  it.each([
    ['names itself without a retry-after', 403, secondaryLimitMessage, coreHeaders],
    [
      'names itself while no quota is left',
      403,
      secondaryLimitMessage,
      { ...coreHeaders, ...exhausted },
    ],
    [
      'uses the older abuse-detection wording',
      403,
      'You have triggered an abuse detection mechanism. Please retry your request again later.',
      coreHeaders,
    ],
    [
      'sends a retry-after with a 403 that says nothing else',
      403,
      'Forbidden',
      { ...coreHeaders, 'retry-after': '30' },
    ],
    ['is a 429 that says nothing else', 429, 'Too Many Requests', coreHeaders],
  ])(
    'classifies a refusal that %s as a secondary rate limit',
    async (_case, status, message, headers) => {
      await withGitHubStub(
        () => json(refusal(message), headers, status),
        async ({ github }) => {
          const result = await github.readRateLimit();

          expect(result).toMatchObject({
            ok: false,
            failure: { kind: 'secondary-rate-limit', status, message },
          });
        }
      );
    }
  );

  it.each([
    [
      'an error that names the secondary rate limit',
      { errors: [{ message: secondaryLimitMessage }] },
      graphqlHeaders,
      secondaryLimitMessage,
    ],
    [
      'a rate-limit error that comes with a retry-after',
      { errors: [{ type: 'RATE_LIMITED', message: 'Slow down.' }] },
      { ...graphqlHeaders, 'retry-after': '45' },
      'Slow down.',
    ],
  ])(
    'classifies a GraphQL response with %s as a secondary rate limit',
    async (_case, body, headers, message) => {
      await withGitHubStub(
        () => json(body, headers),
        async ({ github }) => {
          const result = await github.readRepository();

          expect(result).toMatchObject({
            ok: false,
            failure: { kind: 'secondary-rate-limit', status: 200, message },
          });
        }
      );
    }
  );

  it('fails as a whole when a GraphQL response with complete data carries an error entry', async () => {
    const partial = {
      ...repositoryResponse,
      errors: [
        {
          type: 'FORBIDDEN',
          path: ['repository', 'defaultBranchRef', 0],
          locations: [{ line: 7, column: 5 }],
          extensions: { saml_failure: false },
          message: 'Resource not accessible by personal access token',
        },
        { message: 'Something went wrong while executing your query.' },
      ],
    };
    await withGitHubStub(
      () => json(partial, graphqlHeaders),
      async ({ github }) => {
        const result = await github.readRepository();

        expect(result).toEqual({
          ok: false,
          failure: {
            kind: 'graphql-errors',
            errors: [
              {
                type: 'FORBIDDEN',
                message: 'Resource not accessible by personal access token',
                path: ['repository', 'defaultBranchRef', 0],
                locations: [{ line: 7, column: 5 }],
                extensions: { saml_failure: false },
              },
              {
                type: null,
                message: 'Something went wrong while executing your query.',
                path: null,
                locations: null,
                extensions: null,
              },
            ],
          },
          quota: { ...graphqlQuota, graphqlCost: 1 },
          scopes: graphqlScopes,
        });
      }
    );
  });

  it('exposes the details of a GraphQL error that left no data', async () => {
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

        expect(result).toMatchObject({
          ok: false,
          failure: {
            kind: 'graphql-errors',
            errors: [
              {
                type: 'NOT_FOUND',
                message: "Could not resolve to a Repository with the name 'octo-org/demo'.",
                path: ['repository'],
              },
            ],
          },
        });
      }
    );
  });

  it('rejects a GraphQL error entry of the wrong shape as malformed', async () => {
    await withGitHubStub(
      () => json({ ...repositoryResponse, errors: [{ type: 'NOT_FOUND' }] }, graphqlHeaders),
      async ({ github }) => {
        const result = await github.readRepository();

        expect(result).toMatchObject({
          ok: false,
          failure: { kind: 'malformed-response', message: 'errors.0.message: Required' },
        });
      }
    );
  });

  it('answers normally when a GraphQL response lists no errors', async () => {
    await withGitHubStub(
      () => json({ ...repositoryResponse, errors: [] }, graphqlHeaders),
      async ({ github }) => {
        const result = await github.readRepository();

        expect(result).toMatchObject({ ok: true, value: { nameWithOwner: 'octo-org/demo' } });
      }
    );
  });

  it('reports GitHub as unavailable without quota facts when it cannot be reached', async () => {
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
      failure: { kind: 'unavailable', message: expect.stringContaining('fetch failed') },
      quota: noQuota,
      scopes: null,
    });
  });

  it('reports GitHub as unavailable when it drops the connection without answering', async () => {
    await withGitHubStub(
      () => 'drop',
      async ({ github }) => {
        const [rest, graphql] = [await github.readRateLimit(), await github.readRepository()];

        const expected = {
          ok: false,
          failure: { kind: 'unavailable', message: expect.stringContaining('fetch failed') },
          quota: noQuota,
          scopes: null,
        };
        expect(rest).toEqual(expected);
        expect(graphql).toEqual(expected);
      }
    );
  });

  it('keeps the quota facts GitHub sent when the connection drops before the body completes', async () => {
    const headers = {
      'x-oauth-scopes': 'repo, project',
      'x-ratelimit-limit': '5000',
      'x-ratelimit-remaining': '4962',
      'x-ratelimit-reset': '1767227400',
      'x-ratelimit-resource': 'graphql',
      'x-ratelimit-used': '38',
    };
    await withGitHubStub(
      () => ({ headers, body: '{"data":', dropped: true }),
      async ({ github }) => {
        const result = await github.readRepository();

        expect(result).toEqual({
          ok: false,
          failure: { kind: 'unavailable', message: expect.any(String) },
          quota: {
            resource: 'graphql',
            limit: 5000,
            remaining: 4962,
            used: 38,
            resetAt: '2026-01-01T00:30:00.000Z',
            retryAfterSeconds: null,
            graphqlCost: null,
          },
          scopes: ['repo', 'project'],
        });
      }
    );
  });
});
