import { expect, it } from 'vitest';
import { type GitHubTester, runThroughEveryDriver } from '../src/index.js';
import { headTip, newPullRequest } from './fixtures/new-pull-request.js';
import { drivenAdapterIntegrationTests } from './helpers/tags.js';

const describeRejection = (error: unknown) =>
  error instanceof Error ? `${error.name}: ${error.message}` : String(error);

/**
 * Five pull requests: #1 and #2 open on `main`, #3 closed on `main`, #4 merged into `main` from the
 * head of #1, and #5 open on the head of #1.
 */
function openPullRequests(tester: GitHubTester): void {
  tester.createPullRequest({ headRefName: 'one', headRefOid: headTip });
  tester.createPullRequest({ headRefName: 'two' });
  tester.closePullRequest(tester.createPullRequest({ headRefName: 'three' }));
  tester.mergePullRequest(tester.createPullRequest({ headRefName: 'one' }));
  tester.createPullRequest({ headRefName: 'five', baseRefName: 'one' });
}

const numbersOf = (result: Awaited<ReturnType<GitHubTester['github']['listPullRequests']>>) =>
  result.ok ? result.value.pullRequests.map(({ number }) => number) : result.failure;

it(
  'lists every pull request with every field, in the order they were created',
  drivenAdapterIntegrationTests,
  async () => {
    const result = await runThroughEveryDriver(async (tester) => {
      tester.createPullRequest({
        headRefName: 'use-the-sdk',
        headRefOid: headTip,
        title: 'Use the SDK',
      });
      tester.createPullRequest({ headRefName: 'simulate-github', labels: ['bug'] });
      return tester.github.listPullRequests();
    });

    expect(result).toEqual({
      ok: true,
      value: {
        pullRequests: [
          newPullRequest,
          expect.objectContaining({
            number: 2,
            headRefName: 'simulate-github',
            labels: [expect.objectContaining({ name: 'bug' })],
          }),
        ],
        totalCount: 2,
      },
      quota: {
        resource: 'graphql',
        limit: 5000,
        remaining: 4994,
        used: 6,
        resetAt: '2026-01-01T01:00:00.000Z',
        retryAfterSeconds: null,
        graphqlCost: 6,
      },
      scopes: ['repo', 'project'],
    });
  }
);

it('lists a repository without pull requests as none', drivenAdapterIntegrationTests, async () => {
  const observed = await runThroughEveryDriver(async (tester) => {
    tester.createIssue();
    const result = await tester.github.listPullRequests();
    return { result, requests: tester.requests().length };
  });

  expect(observed.result).toMatchObject({
    ok: true,
    value: { pullRequests: [], totalCount: 0 },
  });
  expect(observed.requests).toBe(1);
});

it.each([
  ['from one head', { head: 'one' }, [1, 4]],
  ['on one base', { base: 'one' }, [5]],
  ['in one state', { states: ['OPEN'] }, [1, 2, 5]],
  ['in one of several states', { states: ['CLOSED', 'MERGED'] }, [3, 4]],
  ['from a head, on a base and in a state', { head: 'one', base: 'main', states: ['MERGED'] }, [4]],
  ['from a head no pull request has', { head: 'nine' }, []],
] as const)(
  'lists only the pull requests %s',
  drivenAdapterIntegrationTests,
  async (_filter, filter, numbers) => {
    const result = await runThroughEveryDriver(async (tester) => {
      openPullRequests(tester);
      return tester.github.listPullRequests(filter);
    });

    expect(numbersOf(result)).toEqual(numbers);
    expect(result).toMatchObject({ ok: true, value: { totalCount: numbers.length } });
  }
);

it(
  'reads a list longer than a page with a request for each page',
  drivenAdapterIntegrationTests,
  async () => {
    const observed = await runThroughEveryDriver(async (tester) => {
      openPullRequests(tester);
      const result = await tester.github.listPullRequests({ pageSize: 2, states: ['OPEN'] });
      return { result, requests: tester.requests() };
    });

    expect(numbersOf(observed.result)).toEqual([1, 2, 5]);
    expect(observed.result.quota).toMatchObject({ used: 2, graphqlCost: 2 });
    expect(observed.requests).toMatchObject([
      { operation: 'listPullRequests', cost: 1 },
      { operation: 'listPullRequests', cost: 1 },
    ]);
  }
);

it(
  'stops at the limit and still reports how many pull requests match',
  drivenAdapterIntegrationTests,
  async () => {
    const observed = await runThroughEveryDriver(async (tester) => {
      openPullRequests(tester);
      const result = await tester.github.listPullRequests({ limit: 3, pageSize: 2 });
      return { result, requests: tester.requests().length };
    });

    expect(numbersOf(observed.result)).toEqual([1, 2, 3]);
    expect(observed.result).toMatchObject({ ok: true, value: { totalCount: 5 } });
    expect(observed.requests).toBe(2);
  }
);

it(
  'fails the list as a whole, with no partial list, when the quota runs out before the last page',
  drivenAdapterIntegrationTests,
  async () => {
    const observed = await runThroughEveryDriver(async (tester) => {
      openPullRequests(tester);
      tester.setQuota('graphql', { limit: 5000, remaining: 1 });
      const result = await tester.github.listPullRequests({ pageSize: 2 });
      return {
        result,
        requests: tester.requests().map(({ cost, failure }) => ({ cost, failure })),
      };
    });

    expect(observed.result).toMatchObject({
      ok: false,
      failure: { kind: 'primary-quota-exhausted' },
      quota: { remaining: 0, graphqlCost: 1 },
    });
    expect(observed.result).not.toHaveProperty('value');
    expect(observed.requests).toEqual([
      { cost: 1, failure: null },
      { cost: 0, failure: { kind: 'primary-quota-exhausted' } },
    ]);
  }
);

it.each([
  ['is unavailable', { kind: 'unavailable' }, { kind: 'unavailable' }],
  ['answers 502', { kind: 'http-status', status: 502 }, { kind: 'server-error', status: 502 }],
  [
    'reports a GraphQL error',
    { kind: 'graphql-errors', errors: [{ type: 'INTERNAL', message: 'Something went wrong' }] },
    { kind: 'graphql-errors' },
  ],
] as const)(
  'fails the list as a whole when GitHub %s',
  drivenAdapterIntegrationTests,
  async (_case, scripted, failure) => {
    const result = await runThroughEveryDriver(async (tester) => {
      openPullRequests(tester);
      tester.failNextRequest(scripted, { operation: 'listPullRequests' });
      return tester.github.listPullRequests();
    });

    expect(result).toMatchObject({ ok: false, failure });
    expect(result).not.toHaveProperty('value');
  }
);

it(
  'fails the list as a whole when a listed pull request has more labels than GitHub serves at once',
  drivenAdapterIntegrationTests,
  async () => {
    const result = await runThroughEveryDriver(async (tester) => {
      tester.createPullRequest({ headRefName: 'one' });
      tester.createPullRequest({
        headRefName: 'two',
        labels: Array.from({ length: 101 }, (_, index) => `label-${index}`),
      });
      return tester.github.listPullRequests();
    });

    expect(result).toMatchObject({
      ok: false,
      failure: {
        kind: 'incomplete-read',
        message:
          'repository.pullRequests.nodes.1.labels: GitHub holds more entries than it returned',
      },
    });
  }
);

it.each([
  ['a page size of 101', { pageSize: 101 }, 'A page holds between 1 and 100 entries, not 101.'],
  ['a limit of 0', { limit: 0 }, 'A limit is a positive integer, not 0.'],
])(
  'rejects %s without a request, through both drivers',
  drivenAdapterIntegrationTests,
  async (_given, options, message) => {
    const observed = await runThroughEveryDriver(async (tester) => ({
      rejection: await tester.github.listPullRequests(options).catch(describeRejection),
      requests: tester.requests().length,
    }));

    expect(observed).toEqual({ rejection: `RangeError: ${message}`, requests: 0 });
  }
);
