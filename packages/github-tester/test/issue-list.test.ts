import { expect, it } from 'vitest';
import { type GitHubTester, runThroughEveryDriver } from '../src/index.js';
import { newIssue } from './fixtures/new-issue.js';
import { drivenAdapterIntegrationTests } from './helpers/tags.js';

const describeRejection = (error: unknown) =>
  error instanceof Error ? `${error.name}: ${error.message}` : String(error);

function createIssues(tester: GitHubTester, count: number): void {
  for (let created = 0; created < count; created += 1) tester.createIssue();
}

it(
  'lists every issue with every field, in the order they were created',
  drivenAdapterIntegrationTests,
  async () => {
    const result = await runThroughEveryDriver(async (tester) => {
      tester.createIssue({ title: 'Use the SDK' });
      tester.createIssue({ title: 'Simulate GitHub', state: 'CLOSED', labels: ['bug'] });
      return tester.github.listIssues();
    });

    expect(result).toEqual({
      ok: true,
      value: {
        issues: [
          newIssue,
          expect.objectContaining({
            number: 2,
            title: 'Simulate GitHub',
            closed: true,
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

it('lists an empty repository as no issues', drivenAdapterIntegrationTests, async () => {
  const observed = await runThroughEveryDriver(async (tester) => {
    const result = await tester.github.listIssues();
    return { result, requests: tester.requests().length };
  });

  expect(observed.result).toMatchObject({ ok: true, value: { issues: [], totalCount: 0 } });
  expect(observed.requests).toBe(1);
});

it(
  'reads a list longer than a page with a request for each page',
  drivenAdapterIntegrationTests,
  async () => {
    const observed = await runThroughEveryDriver(async (tester) => {
      createIssues(tester, 5);
      const result = await tester.github.listIssues({ pageSize: 2 });
      return { result, requests: tester.requests() };
    });

    expect(observed.result).toMatchObject({
      ok: true,
      value: { totalCount: 5 },
      quota: { used: 3, remaining: 4997, graphqlCost: 3 },
    });
    expect(observed.result.ok && observed.result.value.issues.map(({ number }) => number)).toEqual([
      1, 2, 3, 4, 5,
    ]);
    expect(observed.requests.map(({ operation, cost }) => ({ operation, cost }))).toEqual([
      { operation: 'listIssues', cost: 1 },
      { operation: 'listIssues', cost: 1 },
      { operation: 'listIssues', cost: 1 },
    ]);
  }
);

it('reads a list of exactly one page with one request', drivenAdapterIntegrationTests, async () => {
  const observed = await runThroughEveryDriver(async (tester) => {
    createIssues(tester, 2);
    const result = await tester.github.listIssues({ pageSize: 2 });
    return { issues: result.ok && result.value.issues.length, requests: tester.requests().length };
  });

  expect(observed).toEqual({ issues: 2, requests: 1 });
});

it(
  'reads a hundred issues a request unless told otherwise',
  drivenAdapterIntegrationTests,
  async () => {
    const observed = await runThroughEveryDriver(async (tester) => {
      createIssues(tester, 101);
      const result = await tester.github.listIssues();
      return {
        issues: result.ok && result.value.issues.length,
        graphqlCost: result.quota.graphqlCost,
        costs: tester.requests().map(({ cost }) => cost),
      };
    });

    expect(observed).toEqual({ issues: 101, graphqlCost: 12, costs: [6, 6] });
  }
);

it('lists only issues in the states asked for', drivenAdapterIntegrationTests, async () => {
  const listed = await runThroughEveryDriver(async (tester) => {
    tester.createIssue({ title: 'Open' });
    tester.createIssue({ title: 'Closed', state: 'CLOSED' });
    tester.createIssue({ title: 'Also open' });
    const [open, closed, either] = await Promise.all([
      tester.github.listIssues({ states: ['OPEN'], pageSize: 1 }),
      tester.github.listIssues({ states: ['CLOSED'] }),
      tester.github.listIssues({ states: ['OPEN', 'CLOSED'] }),
    ]);
    return [open, closed, either].map(
      (result) =>
        result.ok && {
          titles: result.value.issues.map(({ title }) => title),
          totalCount: result.value.totalCount,
        }
    );
  });

  expect(listed).toEqual([
    { titles: ['Open', 'Also open'], totalCount: 2 },
    { titles: ['Closed'], totalCount: 1 },
    { titles: ['Open', 'Closed', 'Also open'], totalCount: 3 },
  ]);
});

it.each([
  ['inside a page', { limit: 1 }, [1], [1]],
  ['across pages', { limit: 3, pageSize: 2 }, [1, 2, 3], [1, 1]],
  ['beyond the list', { limit: 9, pageSize: 4 }, [1, 2, 3, 4, 5], [1, 1]],
])(
  'reads no further than a limit %s',
  drivenAdapterIntegrationTests,
  async (_case, options, numbers, costs) => {
    const observed = await runThroughEveryDriver(async (tester) => {
      createIssues(tester, 5);
      const result = await tester.github.listIssues(options);
      return { result, costs: tester.requests().map(({ cost }) => cost) };
    });

    expect(observed.result).toMatchObject({ ok: true, value: { totalCount: 5 } });
    expect(observed.result.ok && observed.result.value.issues.map(({ number }) => number)).toEqual(
      numbers
    );
    expect(observed.costs).toEqual(costs);
  }
);

it(
  'fails the list as a whole when the quota runs out before the last page',
  drivenAdapterIntegrationTests,
  async () => {
    const observed = await runThroughEveryDriver(async (tester) => {
      createIssues(tester, 3);
      tester.setQuota('graphql', { limit: 5000, remaining: 2 });
      const result = await tester.github.listIssues({ pageSize: 1 });
      return {
        result,
        requests: tester.requests().map(({ cost, failure }) => ({ cost, failure })),
      };
    });

    expect(observed.result).toEqual({
      ok: false,
      failure: {
        kind: 'primary-quota-exhausted',
        status: 200,
        message: 'API rate limit exceeded for user ID 1.',
      },
      quota: {
        resource: 'graphql',
        limit: 5000,
        remaining: 0,
        used: 5000,
        resetAt: '2026-01-01T01:00:00.000Z',
        retryAfterSeconds: null,
        graphqlCost: 2,
      },
      scopes: ['repo', 'project'],
    });
    expect(observed.requests).toEqual([
      { cost: 1, failure: null },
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
      createIssues(tester, 2);
      tester.failNextRequest(scripted, { operation: 'listIssues' });
      return tester.github.listIssues();
    });

    expect(result).toMatchObject({ ok: false, failure });
    expect(result).not.toHaveProperty('value');
  }
);

it(
  'fails the list as a whole when a listed issue has more labels than GitHub serves at once',
  drivenAdapterIntegrationTests,
  async () => {
    const result = await runThroughEveryDriver(async (tester) => {
      createIssues(tester, 3);
      tester.updateIssue(3, {
        labels: Array.from({ length: 101 }, (_, index) => `label-${index}`),
      });
      return tester.github.listIssues({ pageSize: 2 });
    });

    expect(result).toMatchObject({
      ok: false,
      failure: {
        kind: 'incomplete-read',
        message: 'repository.issues.nodes.0.labels: GitHub holds more entries than it returned',
      },
      quota: { graphqlCost: 2 },
    });
  }
);

it(
  'gives up on a page GitHub never answers when the timeout of the call elapses',
  drivenAdapterIntegrationTests,
  async () => {
    const result = await runThroughEveryDriver(async (tester) => {
      tester.failNextRequest({ kind: 'timing-out' }, { operation: 'listIssues' });
      return tester.github.listIssues({ timeoutMs: 30 });
    });

    expect(result).toMatchObject({ ok: false, failure: { kind: 'timeout' } });
  }
);

it.each([
  ['a page size of 0', { pageSize: 0 }, 'A page holds between 1 and 100 entries, not 0.'],
  ['a page size above 100', { pageSize: 101 }, 'A page holds between 1 and 100 entries, not 101.'],
  ['a limit of 0', { limit: 0 }, 'A limit is a positive integer, not 0.'],
  ['a fractional limit', { limit: 1.5 }, 'A limit is a positive integer, not 1.5.'],
])(
  'rejects %s without a request, through both drivers',
  drivenAdapterIntegrationTests,
  async (_case, options, message) => {
    const observed = await runThroughEveryDriver(async (tester) => {
      const rejection = await tester.github.listIssues(options).catch(describeRejection);
      return { rejection, requests: tester.requests() };
    });

    expect(observed).toEqual({ rejection: `RangeError: ${message}`, requests: [] });
  }
);
