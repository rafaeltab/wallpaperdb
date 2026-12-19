import { expect, it } from 'vitest';
import { json, withGitHubStub } from './helpers/github-stub.js';
import { drivenAdapterIntegrationTests } from './helpers/tags.js';

// The body and header shapes follow a response observed from GitHub's `GET /rate_limit`.
const rateLimitBody = {
  resources: {
    core: { limit: 5000, used: 277, remaining: 4723, reset: 1767229200 },
    search: { limit: 30, used: 0, remaining: 30, reset: 1767225660 },
    graphql: { limit: 5000, used: 38, remaining: 4962, reset: 1767227400 },
    code_search: { limit: 10, used: 3, remaining: 7, reset: 1767225660 },
  },
  rate: { limit: 5000, used: 277, remaining: 4723, reset: 1767229200 },
};
const rateLimitHeaders = {
  'x-oauth-scopes': 'gist, project, read:org, repo, workflow',
  'x-accepted-oauth-scopes': '',
  'x-ratelimit-limit': '5000',
  'x-ratelimit-remaining': '4723',
  'x-ratelimit-reset': '1767229200',
  'x-ratelimit-resource': 'core',
  'x-ratelimit-used': '277',
};

it(
  'reads the current quota of every resource GitHub reports',
  drivenAdapterIntegrationTests,
  async () => {
    await withGitHubStub(
      () => json(rateLimitBody, rateLimitHeaders),
      async ({ github }) => {
        const result = await github.readRateLimit();

        expect(result).toEqual({
          ok: true,
          value: {
            resources: {
              core: {
                limit: 5000,
                used: 277,
                remaining: 4723,
                resetAt: '2026-01-01T01:00:00.000Z',
              },
              search: { limit: 30, used: 0, remaining: 30, resetAt: '2026-01-01T00:01:00.000Z' },
              graphql: {
                limit: 5000,
                used: 38,
                remaining: 4962,
                resetAt: '2026-01-01T00:30:00.000Z',
              },
              code_search: {
                limit: 10,
                used: 3,
                remaining: 7,
                resetAt: '2026-01-01T00:01:00.000Z',
              },
            },
            rate: { limit: 5000, used: 277, remaining: 4723, resetAt: '2026-01-01T01:00:00.000Z' },
          },
          quota: {
            resource: 'core',
            limit: 5000,
            remaining: 4723,
            used: 277,
            resetAt: '2026-01-01T01:00:00.000Z',
            retryAfterSeconds: null,
            graphqlCost: null,
          },
          scopes: ['gist', 'project', 'read:org', 'repo', 'workflow'],
        });
      }
    );
  }
);

it(
  'asks the REST rate limit endpoint with the configured token',
  drivenAdapterIntegrationTests,
  async () => {
    await withGitHubStub(
      () => json(rateLimitBody, rateLimitHeaders),
      async ({ github, requests }) => {
        await github.readRateLimit();

        expect(requests).toHaveLength(1);
        expect(requests[0]).toMatchObject({
          method: 'GET',
          path: '/rate_limit',
          body: '',
          headers: {
            authorization: 'Bearer stub-token',
            accept: 'application/vnd.github+json',
            'x-github-api-version': '2022-11-28',
            'user-agent': 'wallpaperdb-github-sdk',
          },
        });
      }
    );
  }
);
