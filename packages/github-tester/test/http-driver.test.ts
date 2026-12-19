import { createGitHub } from '@wallpaperdb/github-sdk';
import { expect, it } from 'vitest';
import { withHttpTester } from './helpers/http-driver.js';
import { drivenAdapterIntegrationTests } from './helpers/tags.js';

const target = { owner: 'octocat', repository: 'demo', project: { owner: 'octocat', number: 1 } };

it(
  'serves the model to any SDK instance configured with its base URL and token',
  drivenAdapterIntegrationTests,
  async () => {
    await withHttpTester(async (tester, baseUrl) => {
      const github = createGitHub({ ...target, baseUrl, token: 'github-tester-token' });

      const [repository, rateLimit] = [await github.readRepository(), await github.readRateLimit()];

      expect(tester.driver).toBe('http');
      expect(tester.http?.token).toBe('github-tester-token');
      expect(repository).toMatchObject({ ok: true, value: { nameWithOwner: 'octocat/demo' } });
      expect(rateLimit).toMatchObject({
        ok: true,
        value: { resources: { graphql: { used: 1 } } },
      });
    });
  }
);

it(
  'records the HTTP requests the SDK sent for each operation',
  drivenAdapterIntegrationTests,
  async () => {
    await withHttpTester(async (tester) => {
      await tester.github.readRateLimit();
      await tester.github.readRepository();

      const [rateLimit, repository] = tester.http?.requests() ?? [];
      const headers = {
        authorization: 'Bearer github-tester-token',
        accept: 'application/vnd.github+json',
        'x-github-api-version': '2022-11-28',
      };
      expect(rateLimit).toMatchObject({ method: 'GET', path: '/rate_limit', headers, body: '' });
      expect(repository).toMatchObject({
        method: 'POST',
        path: '/graphql',
        headers: { ...headers, 'content-type': 'application/json' },
      });
      expect(JSON.parse(repository.body)).toMatchObject({
        query: expect.stringMatching(/^query ReadRepository\(/),
        variables: { owner: 'octocat', name: 'demo' },
      });
    });
  }
);

it(
  'refuses a token the simulated GitHub did not issue',
  drivenAdapterIntegrationTests,
  async () => {
    await withHttpTester(async (tester, baseUrl) => {
      const github = createGitHub({ ...target, baseUrl, token: 'someone-elses-token' });

      const result = await github.readRepository();

      expect(result).toMatchObject({
        ok: false,
        failure: { kind: 'authentication', status: 401, message: 'Bad credentials' },
        scopes: null,
      });
      expect(tester.requests()).toEqual([]);
      expect(tester.http?.requests()).toHaveLength(1);
    });
  }
);

it(
  'answers a query for another repository the way GitHub does',
  drivenAdapterIntegrationTests,
  async () => {
    await withHttpTester(async (_tester, baseUrl) => {
      const response = await fetch(`${baseUrl}/graphql`, {
        method: 'POST',
        headers: { authorization: 'Bearer github-tester-token' },
        body: JSON.stringify({
          query:
            'query ReadRepository($owner: String!, $name: String!) { repository(owner: $owner, name: $name) { name } rateLimit { cost } }',
          variables: { owner: 'octocat', name: 'missing' },
        }),
      });

      expect(response.status).toBe(200);
      expect(response.headers.get('x-ratelimit-resource')).toBe('graphql');
      expect(await response.json()).toEqual({
        data: { repository: null, rateLimit: { cost: 1 } },
        errors: [
          {
            type: 'NOT_FOUND',
            path: ['repository'],
            locations: [{ line: 1, column: 57 }],
            message: "Could not resolve to a Repository with the name 'octocat/missing'.",
          },
        ],
      });
    });
  }
);

it(
  'finds the repository whatever the letter case of its name',
  drivenAdapterIntegrationTests,
  async () => {
    await withHttpTester(async (_tester, baseUrl) => {
      const github = createGitHub({
        ...target,
        owner: 'OctoCat',
        repository: 'DEMO',
        baseUrl,
        token: 'github-tester-token',
      });

      const result = await github.readRepository();

      expect(result).toMatchObject({ ok: true, value: { nameWithOwner: 'octocat/demo' } });
    });
  }
);

it(
  'reports a failed read of another repository through the SDK',
  drivenAdapterIntegrationTests,
  async () => {
    await withHttpTester(async (_tester, baseUrl) => {
      const github = createGitHub({
        ...target,
        repository: 'missing',
        baseUrl,
        token: 'github-tester-token',
      });

      const result = await github.readRepository();

      expect(result).toMatchObject({
        ok: false,
        failure: {
          kind: 'graphql-errors',
          errors: [
            {
              type: 'NOT_FOUND',
              message: "Could not resolve to a Repository with the name 'octocat/missing'.",
              path: ['repository'],
            },
          ],
        },
        quota: { resource: 'graphql', remaining: 4999, graphqlCost: 1 },
      });
    });
  }
);

it(
  'answers a query that misses a variable with a GraphQL error',
  drivenAdapterIntegrationTests,
  async () => {
    await withHttpTester(async (_tester, baseUrl) => {
      const response = await fetch(`${baseUrl}/graphql`, {
        method: 'POST',
        headers: { authorization: 'Bearer github-tester-token' },
        body: JSON.stringify({
          query:
            'query ReadRepository($owner: String!, $name: String!) { repository(owner: $owner, name: $name) { name } }',
          variables: { owner: 'octocat' },
        }),
      });

      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({
        errors: [
          {
            locations: [{ line: 1, column: 39 }],
            message: 'Variable "$name" of required type "String!" was not provided.',
          },
        ],
      });
    });
  }
);

it(
  'answers a scripted partial failure with the data and the errors together',
  drivenAdapterIntegrationTests,
  async () => {
    await withHttpTester(async (tester, baseUrl) => {
      tester.failNextRequest({
        kind: 'graphql-errors',
        errors: [{ type: 'FORBIDDEN', path: ['repository', 'name'], message: 'Not allowed.' }],
      });

      const response = await fetch(`${baseUrl}/graphql`, {
        method: 'POST',
        headers: { authorization: 'Bearer github-tester-token' },
        body: JSON.stringify({
          query:
            'query ReadRepository($owner: String!, $name: String!) { repository(owner: $owner, name: $name) { name } rateLimit { cost } }',
          variables: { owner: 'octocat', name: 'demo' },
        }),
      });

      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({
        data: { repository: { name: 'demo' }, rateLimit: { cost: 1 } },
        errors: [{ type: 'FORBIDDEN', path: ['repository', 'name'], message: 'Not allowed.' }],
      });
    });
  }
);

it(
  "answers scripted refusals and an exhausted quota in GitHub's wire format",
  drivenAdapterIntegrationTests,
  async () => {
    await withHttpTester(async (tester, baseUrl) => {
      const send = async (path: string, method: string, body?: string) => {
        const response = await fetch(`${baseUrl}${path}`, {
          method,
          headers: { authorization: 'Bearer github-tester-token' },
          body,
        });
        return {
          status: response.status,
          retryAfter: response.headers.get('retry-after'),
          remaining: response.headers.get('x-ratelimit-remaining'),
          body: await response.json(),
        };
      };
      tester.failNextRequest({ kind: 'secondary-rate-limit', retryAfterSeconds: 60 });
      tester.failNextRequest({ kind: 'http-status', status: 503 });
      const secondary = await send('/rate_limit', 'GET');
      const serverError = await send('/rate_limit', 'GET');
      tester.setQuota('graphql', { limit: 5000, remaining: 0 });
      const exhausted = await send(
        '/graphql',
        'POST',
        JSON.stringify({ query: 'query ReadRepository { rateLimit { cost } }' })
      );

      expect(secondary).toEqual({
        status: 403,
        retryAfter: '60',
        remaining: '5000',
        body: {
          message:
            'You have exceeded a secondary rate limit. Please wait a few minutes before you try again.',
          documentation_url: 'https://docs.github.com/rest',
          status: '403',
        },
      });
      expect(serverError).toEqual({
        status: 503,
        retryAfter: null,
        remaining: null,
        body: {
          message: 'Server Error',
          documentation_url: 'https://docs.github.com/rest',
          status: '503',
        },
      });
      expect(exhausted).toEqual({
        status: 200,
        retryAfter: null,
        remaining: '0',
        body: {
          errors: [{ type: 'RATE_LIMITED', message: 'API rate limit exceeded for user ID 1.' }],
        },
      });
    });
  }
);

it(
  'answers with what the model holds once the scenario has prepared the request',
  drivenAdapterIntegrationTests,
  async () => {
    const prepared: string[] = [];
    let prepare = () => {};
    await withHttpTester(
      async (tester) => {
        prepare = () => tester.updateRepository({ description: 'Prepared' });

        const repository = await tester.github.readRepository();

        expect(repository).toMatchObject({ ok: true, value: { description: 'Prepared' } });
        expect(prepared).toEqual(['/graphql']);
      },
      {
        beforeAnswer: async ({ path }) => {
          prepared.push(path);
          prepare();
        },
      }
    );
  }
);

it(
  'does not answer or charge a request its caller stopped waiting for',
  drivenAdapterIntegrationTests,
  async () => {
    const stopped = new AbortController();
    await withHttpTester(
      async (tester) => {
        const repository = await tester.github.readRepository({ signal: stopped.signal });

        expect(repository).toMatchObject({ ok: false, failure: { kind: 'cancelled' } });
        expect(tester.requests()).toEqual([]);
      },
      {
        beforeAnswer: async (_request, gone) => {
          stopped.abort();
          await new Promise<void>((resolve) => gone.addEventListener('abort', () => resolve()));
        },
      }
    );
  }
);

it(
  'leaves a request unanswered and fails the test when preparing it fails',
  drivenAdapterIntegrationTests,
  async () => {
    const run = withHttpTester(
      async (tester) => {
        expect(await tester.github.readRepository()).toMatchObject({
          ok: false,
          failure: { kind: 'unavailable' },
        });
      },
      { beforeAnswer: () => Promise.reject(new Error('Nothing prepared')) }
    );

    await expect(run).rejects.toMatchObject({ errors: [{ message: 'Nothing prepared' }] });
  }
);
