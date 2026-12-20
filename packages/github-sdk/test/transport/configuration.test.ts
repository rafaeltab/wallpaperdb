import { expect, it } from 'vitest';
import { createGitHub } from '../../src/index.js';
import { gitHubAt, json, withGitHubStub } from '../helpers/github-stub.js';
import { drivenAdapterIntegrationTests, functionalDetailTests } from '../helpers/tags.js';

it('refuses a base URL that is not absolute', functionalDetailTests, () => {
  expect(() =>
    createGitHub({
      baseUrl: 'api.github.example',
      token: 'token',
      owner: 'octo-org',
      repository: 'demo',
      project: { owner: 'octo-org', number: 7 },
    })
  ).toThrow(TypeError);
});

it.each(['/api/v3', '/api/v3/'])(
  'resolves REST and GraphQL paths below a base URL ending in %s',
  drivenAdapterIntegrationTests,
  async (prefix) => {
    await withGitHubStub(
      () => json({}),
      async ({ baseUrl, requests }) => {
        const github = gitHubAt(`${baseUrl}${prefix}`);

        await github.readRateLimit();
        await github.readRepository();

        expect(requests.map(({ method, path }) => `${method} ${path}`)).toEqual([
          'GET /api/v3/rate_limit',
          'POST /api/v3/graphql',
        ]);
      }
    );
  }
);

it(
  'names the caller to GitHub with the configured user agent',
  drivenAdapterIntegrationTests,
  async () => {
    await withGitHubStub(
      () => json({}),
      async ({ baseUrl, requests }) => {
        const github = createGitHub({
          baseUrl,
          token: 'token',
          owner: 'octo-org',
          repository: 'demo',
          project: { owner: 'octo-org', number: 7 },
          userAgent: 'octo-app/1.0',
        });

        await github.readRateLimit();

        expect(requests[0]?.headers['user-agent']).toBe('octo-app/1.0');
      }
    );
  }
);
