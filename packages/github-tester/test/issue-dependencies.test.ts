import { expect, it } from 'vitest';
import { type GitHubTester, runThroughEveryDriver } from '../src/index.js';
import { newRestIssue, restUser } from './fixtures/rest-issue.js';
import { drivenAdapterIntegrationTests } from './helpers/tags.js';

const describeRejection = (error: unknown) =>
  error instanceof Error ? `${error.name}: ${error.message}` : String(error);

const coreQuota = {
  resource: 'core',
  limit: 5000,
  remaining: 4999,
  used: 1,
  resetAt: '2026-01-01T01:00:00.000Z',
  retryAfterSeconds: null,
  graphqlCost: null,
};

/** Creates an issue that every issue created before it blocks, and returns its number. */
function createBlockedIssue(tester: GitHubTester, blockers: number): number {
  const blocking = Array.from({ length: blockers }, () => tester.createIssue());
  const number = tester.createIssue();
  for (const blocker of blocking) tester.addBlockedBy(number, blocker);
  return number;
}

it(
  'reads every field of the issues that block an issue through the REST dependencies endpoint',
  drivenAdapterIntegrationTests,
  async () => {
    const result = await runThroughEveryDriver(async (tester) => {
      const blocker = tester.createIssue({ title: 'Build the SDK' });
      const number = tester.createIssue({ title: 'Use the SDK' });
      tester.addBlockedBy(number, blocker);
      return tester.github.readIssueBlockedBy(number);
    });

    expect(result).toEqual({
      ok: true,
      value: [newRestIssue],
      quota: coreQuota,
      scopes: ['repo', 'project'],
    });
  }
);

it(
  'shows what the DSL gave a blocker in the words of the REST API',
  drivenAdapterIntegrationTests,
  async () => {
    const result = await runThroughEveryDriver(async (tester) => {
      const blocker = tester.createIssue({
        title: 'Build the SDK',
        author: 'hubot',
        body: 'Read GitHub through one interface.',
        labels: ['bug'],
        assignees: ['hubot'],
        commentCount: 3,
        authorAssociation: 'MEMBER',
      });
      tester.setLabel('bug', { color: 'd73a4a', description: 'Broken', isDefault: true });
      const number = tester.createIssue();
      tester.addBlockedBy(number, blocker);
      tester.advanceTime(60_000);
      tester.updateIssue(blocker, {
        state: 'CLOSED',
        stateReason: 'NOT_PLANNED',
        locked: true,
        activeLockReason: 'TOO_HEATED',
      });
      return tester.github.readIssueBlockedBy(number);
    });

    expect(result).toMatchObject({
      ok: true,
      value: [
        {
          ...newRestIssue,
          active_lock_reason: 'too heated',
          assignees: [restUser('hubot', 99629467)],
          author_association: 'MEMBER',
          body: 'Read GitHub through one interface.',
          closed_at: '2026-01-01T00:01:00Z',
          comments: 3,
          labels: [
            {
              archived_at: null,
              color: 'd73a4a',
              default: true,
              description: 'Broken',
              id: 97909,
              name: 'bug',
              node_id: 'LA_bug',
              url: 'https://api.github.com/repos/octocat/demo/labels/bug',
            },
          ],
          locked: true,
          state: 'closed',
          state_reason: 'not_planned',
          updated_at: '2026-01-01T00:01:00Z',
          user: restUser('hubot', 99629467),
        },
      ],
    });
  }
);

it(
  'reads the same blockers through the GraphQL field and the REST endpoint, in the order of each',
  drivenAdapterIntegrationTests,
  async () => {
    const observed = await runThroughEveryDriver(async (tester) => {
      const number = createBlockedIssue(tester, 3);
      tester.removeBlockedBy(number, 2);
      const [issue, blockedBy] = [
        await tester.github.readIssue(number),
        await tester.github.readIssueBlockedBy(number),
      ];
      return {
        graphql: issue.ok && issue.value.blockedBy.map((blocker) => blocker.number),
        rest: blockedBy.ok && blockedBy.value.map((blocker) => blocker.number),
      };
    });

    expect(observed).toEqual({ graphql: [3, 1], rest: [1, 3] });
  }
);

it(
  'reads an issue that nothing blocks as an empty list, with one request',
  drivenAdapterIntegrationTests,
  async () => {
    const observed = await runThroughEveryDriver(async (tester) => {
      const result = await tester.github.readIssueBlockedBy(tester.createIssue());
      return { result, requests: tester.requests().length };
    });

    expect(observed.result).toEqual({
      ok: true,
      value: [],
      quota: coreQuota,
      scopes: ['repo', 'project'],
    });
    expect(observed.requests).toBe(1);
  }
);

it.each([
  ['with a request for each page', { pageSize: 2 }, 3],
  ['of exactly one page with one request', { pageSize: 5 }, 1],
  ['a hundred a request unless told otherwise', {}, 1],
])('reads blockers %s', drivenAdapterIntegrationTests, async (_case, options, requests) => {
  const observed = await runThroughEveryDriver(async (tester) => {
    const result = await tester.github.readIssueBlockedBy(createBlockedIssue(tester, 5), options);
    return { result, requests: tester.requests() };
  });

  expect(observed.result).toMatchObject({
    ok: true,
    quota: { resource: 'core', used: requests, remaining: 5000 - requests, graphqlCost: null },
  });
  expect(observed.result.ok && observed.result.value.map(({ number }) => number)).toEqual([
    1, 2, 3, 4, 5,
  ]);
  expect(observed.requests).toEqual(
    Array.from({ length: requests }, () => ({
      operation: 'readIssueBlockedBy',
      api: 'rest',
      resource: 'core',
      cost: 1,
      at: '2026-01-01T00:00:00.000Z',
      failure: null,
    }))
  );
});

it(
  'reads more than a hundred blockers across requests',
  drivenAdapterIntegrationTests,
  async () => {
    const observed = await runThroughEveryDriver(async (tester) => {
      const result = await tester.github.readIssueBlockedBy(createBlockedIssue(tester, 101));
      return { blockers: result.ok && result.value.length, requests: tester.requests().length };
    });

    expect(observed).toEqual({ blockers: 101, requests: 2 });
  }
);

it(
  'reports an issue the repository does not have as not found',
  drivenAdapterIntegrationTests,
  async () => {
    const observed = await runThroughEveryDriver(async (tester) => {
      tester.createIssue();
      const result = await tester.github.readIssueBlockedBy(2);
      return {
        result,
        requests: tester.requests().map(({ cost, failure }) => ({ cost, failure })),
      };
    });

    expect(observed.result).toEqual({
      ok: false,
      failure: { kind: 'not-found', status: 404, message: 'Not Found' },
      quota: coreQuota,
      scopes: ['repo', 'project'],
    });
    expect(observed.requests).toEqual([{ cost: 1, failure: null }]);
  }
);

it(
  'refuses the read once the REST quota is exhausted, until the quota resets',
  drivenAdapterIntegrationTests,
  async () => {
    const observed = await runThroughEveryDriver(async (tester) => {
      const number = createBlockedIssue(tester, 1);
      tester.setQuota('core', { limit: 5000, remaining: 0 });
      const refused = await tester.github.readIssueBlockedBy(number);
      tester.advanceTime(3_600_000);
      const afterReset = await tester.github.readIssueBlockedBy(number);
      return { refused, afterReset: [afterReset.ok, afterReset.quota.remaining] };
    });

    expect(observed).toEqual({
      refused: {
        ok: false,
        failure: {
          kind: 'primary-quota-exhausted',
          status: 403,
          message: 'API rate limit exceeded for user ID 1.',
        },
        quota: { ...coreQuota, remaining: 0, used: 5000 },
        scopes: ['repo', 'project'],
      },
      afterReset: [true, 4999],
    });
  }
);

it(
  'fails the read as a whole when the quota runs out before the last page of blockers',
  drivenAdapterIntegrationTests,
  async () => {
    const observed = await runThroughEveryDriver(async (tester) => {
      const number = createBlockedIssue(tester, 3);
      tester.setQuota('core', { limit: 5000, remaining: 2 });
      const result = await tester.github.readIssueBlockedBy(number, { pageSize: 1 });
      return {
        result,
        requests: tester.requests().map(({ cost, failure }) => ({ cost, failure })),
      };
    });

    expect(observed.result).toMatchObject({
      ok: false,
      failure: { kind: 'primary-quota-exhausted', status: 403 },
      quota: { resource: 'core', remaining: 0 },
    });
    expect(observed.result).not.toHaveProperty('value');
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
    'limits the rate of requests',
    { kind: 'secondary-rate-limit', retryAfterSeconds: 60 },
    { kind: 'secondary-rate-limit', status: 403 },
  ],
] as const)(
  'fails the read of blockers as a whole when GitHub %s',
  drivenAdapterIntegrationTests,
  async (_case, scripted, failure) => {
    const result = await runThroughEveryDriver(async (tester) => {
      const number = createBlockedIssue(tester, 2);
      tester.failNextRequest(scripted, { operation: 'readIssueBlockedBy' });
      return tester.github.readIssueBlockedBy(number);
    });

    expect(result).toMatchObject({ ok: false, failure });
    expect(result).not.toHaveProperty('value');
  }
);

it(
  'gives up on a page of blockers GitHub never answers when the timeout of the call elapses',
  drivenAdapterIntegrationTests,
  async () => {
    const result = await runThroughEveryDriver(async (tester) => {
      const number = createBlockedIssue(tester, 1);
      tester.failNextRequest({ kind: 'timing-out' }, { operation: 'readIssueBlockedBy' });
      return tester.github.readIssueBlockedBy(number, { timeoutMs: 30 });
    });

    expect(result).toMatchObject({ ok: false, failure: { kind: 'timeout' } });
  }
);

it(
  'cancels the read before it reaches GitHub when the signal is already aborted',
  drivenAdapterIntegrationTests,
  async () => {
    const observed = await runThroughEveryDriver(async (tester) => {
      const number = createBlockedIssue(tester, 1);
      const result = await tester.github.readIssueBlockedBy(number, {
        signal: AbortSignal.abort(),
      });
      return { failure: !result.ok && result.failure, requests: tester.requests() };
    });

    expect(observed).toEqual({ failure: { kind: 'cancelled' }, requests: [] });
  }
);

it.each([
  ['an issue number of 0', 0, {}, 'An issue number is a positive integer, not 0.'],
  ['a fractional issue number', 1.5, {}, 'An issue number is a positive integer, not 1.5.'],
  ['a page size of 0', 1, { pageSize: 0 }, 'A page holds between 1 and 100 entries, not 0.'],
  [
    'a page size above 100',
    1,
    { pageSize: 101 },
    'A page holds between 1 and 100 entries, not 101.',
  ],
])(
  'rejects %s without a request, through both drivers',
  drivenAdapterIntegrationTests,
  async (_case, number, options, message) => {
    const observed = await runThroughEveryDriver(async (tester) => {
      const rejection = await tester.github
        .readIssueBlockedBy(number, options)
        .catch(describeRejection);
      return { rejection, requests: tester.requests() };
    });

    expect(observed).toEqual({ rejection: `RangeError: ${message}`, requests: [] });
  }
);
