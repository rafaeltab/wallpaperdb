import type { GitHubFailure, ResponseFacts } from '@wallpaperdb/github-sdk';
import { expect, it, vi } from 'vitest';
import {
  httpDriver,
  runThroughEveryDriver,
  type ScriptedFailure,
  sdkDriver,
  startGitHubTester,
} from '../src/index.js';
import { drivenAdapterIntegrationTests } from './helpers/tags.js';

const noFacts: ResponseFacts = {
  quota: {
    resource: null,
    limit: null,
    remaining: null,
    used: null,
    resetAt: null,
    retryAfterSeconds: null,
    graphqlCost: null,
  },
  scopes: null,
};
const unspent = {
  limit: 5000,
  remaining: 5000,
  used: 0,
  resetAt: '2026-01-01T01:00:00.000Z',
  retryAfterSeconds: null,
  graphqlCost: null,
};
const graphqlFacts: ResponseFacts = {
  quota: { ...unspent, resource: 'graphql' },
  scopes: ['repo', 'project'],
};
const coreFacts: ResponseFacts = {
  quota: { ...unspent, resource: 'core' },
  scopes: ['repo', 'project'],
};
const connectionClosed: GitHubFailure = {
  kind: 'unavailable',
  message: 'fetch failed: other side closed',
};
const secondaryLimit: GitHubFailure = {
  kind: 'secondary-rate-limit',
  status: 403,
  message:
    'You have exceeded a secondary rate limit. Please wait a few minutes before you try again.',
};

it.each<[string, ScriptedFailure, GitHubFailure, readonly [ResponseFacts, ResponseFacts]]>([
  ['GitHub being unavailable', { kind: 'unavailable' }, connectionClosed, [noFacts, noFacts]],
  [
    'HTTP 401',
    { kind: 'http-status', status: 401 },
    { kind: 'authentication', status: 401, message: 'Bad credentials' },
    [noFacts, noFacts],
  ],
  [
    'HTTP 403',
    { kind: 'http-status', status: 403 },
    {
      kind: 'permission',
      status: 403,
      message: 'Resource not accessible by personal access token',
    },
    [graphqlFacts, coreFacts],
  ],
  [
    'HTTP 404',
    { kind: 'http-status', status: 404 },
    { kind: 'not-found', status: 404, message: 'Not Found' },
    [graphqlFacts, coreFacts],
  ],
  [
    'HTTP 410',
    { kind: 'http-status', status: 410 },
    { kind: 'validation-rejected', status: 410, message: 'Gone', errors: [] },
    [graphqlFacts, coreFacts],
  ],
  [
    'HTTP 422',
    { kind: 'http-status', status: 422 },
    { kind: 'validation-rejected', status: 422, message: 'Validation Failed', errors: [] },
    [graphqlFacts, coreFacts],
  ],
  [
    'HTTP 500',
    { kind: 'http-status', status: 500 },
    { kind: 'server-error', status: 500, message: 'Server Error' },
    [noFacts, noFacts],
  ],
  [
    'HTTP 503',
    { kind: 'http-status', status: 503 },
    { kind: 'server-error', status: 503, message: 'Server Error' },
    [noFacts, noFacts],
  ],
  [
    'a secondary rate limit without a retry-after',
    { kind: 'secondary-rate-limit' },
    secondaryLimit,
    [graphqlFacts, coreFacts],
  ],
])(
  'reports scripted %s identically through both drivers',
  drivenAdapterIntegrationTests,
  async (_case, scripted, failure, [graphql, core]) => {
    const observed = await runThroughEveryDriver(async (tester) => {
      tester.failNextRequest(scripted, { times: 2 });
      return [
        await tester.github.readRepository(),
        await tester.github.readRateLimit(),
        (await tester.github.readRepository()).ok,
      ];
    });

    expect(observed).toEqual([
      { ok: false, failure, ...graphql },
      { ok: false, failure, ...core },
      true,
    ]);
  }
);

it(
  'reports the retry-after of a scripted secondary rate limit',
  drivenAdapterIntegrationTests,
  async () => {
    const observed = await runThroughEveryDriver(async (tester) => {
      tester.failNextRequest({ kind: 'secondary-rate-limit', retryAfterSeconds: 60 }, { times: 2 });
      return [await tester.github.readRepository(), await tester.github.readRateLimit()];
    });

    expect(observed).toEqual([
      {
        ok: false,
        failure: secondaryLimit,
        quota: { ...graphqlFacts.quota, retryAfterSeconds: 60 },
        scopes: ['repo', 'project'],
      },
      {
        ok: false,
        failure: secondaryLimit,
        quota: { ...coreFacts.quota, retryAfterSeconds: 60 },
        scopes: ['repo', 'project'],
      },
    ]);
  }
);

it(
  'reports a scripted 403 on a resource with no quota left as the exhausted quota GitHub signals',
  drivenAdapterIntegrationTests,
  async () => {
    const observed = await runThroughEveryDriver(async (tester) => {
      tester.setQuota('graphql', { limit: 5000, remaining: 0 });
      tester.failNextRequest({ kind: 'http-status', status: 403 }, { times: 2 });
      return [await tester.github.readRepository(), await tester.github.readRateLimit()];
    });

    const message = 'Resource not accessible by personal access token';
    expect(observed).toEqual([
      {
        ok: false,
        failure: { kind: 'primary-quota-exhausted', status: 403, message },
        quota: { ...graphqlFacts.quota, remaining: 0, used: 5000 },
        scopes: ['repo', 'project'],
      },
      { ok: false, failure: { kind: 'permission', status: 403, message }, ...coreFacts },
    ]);
  }
);

it('lets a call time out when GitHub does not answer', drivenAdapterIntegrationTests, async () => {
  const observed = await runThroughEveryDriver(async (tester) => {
    tester.failNextRequest({ kind: 'timing-out' }, { times: 2 });
    return [
      await tester.github.readRepository({ timeoutMs: 20 }),
      await tester.github.readRateLimit({
        timeoutMs: 20,
        signal: new AbortController().signal,
      }),
      (await tester.github.readRepository({ timeoutMs: 30_000 })).ok,
    ];
  });

  expect(observed).toEqual([
    { ok: false, failure: { kind: 'timeout' }, ...noFacts },
    { ok: false, failure: { kind: 'timeout' }, ...noFacts },
    true,
  ]);
});

it(
  'lets the caller cancel a call GitHub does not answer',
  drivenAdapterIntegrationTests,
  async () => {
    const observed = await runThroughEveryDriver(async (tester) => {
      tester.failNextRequest({ kind: 'timing-out' });
      const caller = new AbortController();
      const call = tester.github.readRepository({ signal: caller.signal, timeoutMs: 30_000 });
      await vi.waitFor(() => expect(tester.requests()).toHaveLength(1));
      caller.abort();
      return call;
    });

    expect(observed).toEqual({ ok: false, failure: { kind: 'cancelled' }, ...noFacts });
  }
);

it.each([
  ['http', httpDriver],
  ['sdk', sdkDriver],
] as const)(
  'ends a call GitHub never answered when the tester stops, through the %s driver',
  drivenAdapterIntegrationTests,
  async (_name, driver) => {
    const tester = await startGitHubTester({ driver: driver() });
    tester.failNextRequest({ kind: 'timing-out' });
    const call = tester.github.readRepository();
    await vi.waitFor(() => expect(tester.requests()).toHaveLength(1));

    await tester.stop();

    expect(await call).toEqual({ ok: false, failure: connectionClosed, ...noFacts });
  }
);

it(
  'rejects a timeout that is not a duration through both drivers',
  drivenAdapterIntegrationTests,
  async () => {
    const observed = await runThroughEveryDriver((tester) =>
      tester.github.readRepository({ timeoutMs: -1 }).then(
        () => 'answered',
        (error: Error) => error.name
      )
    );

    expect(observed).toBe('RangeError');
  }
);

it(
  'fails a GraphQL read as a whole when scripted errors accompany its data',
  drivenAdapterIntegrationTests,
  async () => {
    const observed = await runThroughEveryDriver(async (tester) => {
      tester.failNextRequest({
        kind: 'graphql-errors',
        errors: [
          {
            type: 'FORBIDDEN',
            path: ['repository', 'defaultBranchRef'],
            message: 'Resource not accessible by personal access token',
          },
          { message: 'Something went wrong while executing your query.' },
        ],
      });
      return [
        (await tester.github.readRateLimit()).ok,
        await tester.github.readRepository(),
        (await tester.github.readRepository()).ok,
      ];
    });

    expect(observed).toEqual([
      true,
      {
        ok: false,
        failure: {
          kind: 'graphql-errors',
          errors: [
            {
              type: 'FORBIDDEN',
              message: 'Resource not accessible by personal access token',
              path: ['repository', 'defaultBranchRef'],
              locations: null,
              extensions: null,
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
        quota: { ...graphqlFacts.quota, remaining: 4999, used: 1, graphqlCost: 1 },
        scopes: ['repo', 'project'],
      },
      true,
    ]);
  }
);

const failureKinds = (results: readonly { ok: boolean; failure?: GitHubFailure }[]) =>
  results.map((result) => result.failure?.kind ?? null);

it('uses scripted failures in order, one request each', drivenAdapterIntegrationTests, async () => {
  const observed = await runThroughEveryDriver(async (tester) => {
    tester.failNextRequest({ kind: 'http-status', status: 503 });
    tester.failNextRequest({ kind: 'http-status', status: 404 });
    return failureKinds([
      await tester.github.readRepository(),
      await tester.github.readRepository(),
      await tester.github.readRepository(),
    ]);
  });

  expect(observed).toEqual(['server-error', 'not-found', null]);
});

it('fails only the operation a script names', drivenAdapterIntegrationTests, async () => {
  const observed = await runThroughEveryDriver(async (tester) => {
    tester.failNextRequest({ kind: 'http-status', status: 404 }, { operation: 'readRepository' });
    return failureKinds([
      await tester.github.readRateLimit(),
      await tester.github.readRepository(),
      await tester.github.readRepository(),
    ]);
  });

  expect(observed).toEqual([null, 'not-found', null]);
});

it(
  'keeps failing every request until the test clears the script',
  drivenAdapterIntegrationTests,
  async () => {
    const observed = await runThroughEveryDriver(async (tester) => {
      tester.failNextRequest({ kind: 'unavailable' }, { times: Number.POSITIVE_INFINITY });
      const duringOutage = [
        await tester.github.readRepository(),
        await tester.github.readRateLimit(),
        await tester.github.readRepository(),
      ];
      tester.clearScriptedFailures();
      return failureKinds([...duringOutage, await tester.github.readRepository()]);
    });

    expect(observed).toEqual(['unavailable', 'unavailable', 'unavailable', null]);
  }
);

it(
  'records refused and unanswered requests without a quota cost',
  drivenAdapterIntegrationTests,
  async () => {
    const requests = await runThroughEveryDriver(async (tester) => {
      tester.failNextRequest({ kind: 'unavailable' });
      tester.failNextRequest({ kind: 'http-status', status: 404 });
      tester.failNextRequest({ kind: 'graphql-errors', errors: [{ message: 'Timed out.' }] });
      await tester.github.readRepository();
      await tester.github.readRateLimit();
      await tester.github.readRepository();
      tester.setQuota('graphql', { limit: 10, remaining: 0 });
      await tester.github.readRepository();
      return tester.requests();
    });

    const repository = {
      operation: 'readRepository',
      api: 'graphql',
      resource: 'graphql',
      at: '2026-01-01T00:00:00.000Z',
    };
    expect(requests).toEqual([
      { ...repository, cost: 0, failure: { kind: 'unavailable' } },
      {
        operation: 'readRateLimit',
        api: 'rest',
        resource: 'core',
        at: '2026-01-01T00:00:00.000Z',
        cost: 0,
        failure: { kind: 'http-status', status: 404 },
      },
      {
        ...repository,
        cost: 1,
        failure: { kind: 'graphql-errors', errors: [{ message: 'Timed out.' }] },
      },
      { ...repository, cost: 0, failure: { kind: 'primary-quota-exhausted' } },
    ]);
  }
);

it.each<[string, ScriptedFailure, object, string]>([
  ['no request', { kind: 'unavailable' }, { times: 0 }, 'A script cannot fail 0 requests.'],
  [
    'part of a request',
    { kind: 'unavailable' },
    { times: 1.5 },
    'A script cannot fail 1.5 requests.',
  ],
  [
    'a retry-after in the past',
    { kind: 'secondary-rate-limit', retryAfterSeconds: -1 },
    {},
    'GitHub cannot ask to retry after -1 seconds.',
  ],
  [
    'a GraphQL failure without an error',
    { kind: 'graphql-errors', errors: [] },
    {},
    'A scripted GraphQL failure needs at least one error.',
  ],
])(
  'refuses a script for %s',
  drivenAdapterIntegrationTests,
  async (_case, failure, scope, message) => {
    const observed = await runThroughEveryDriver(async (tester) => {
      try {
        tester.failNextRequest(failure, scope);
        return 'scripted';
      } catch (error) {
        return error;
      }
    });

    expect(observed).toEqual(new RangeError(message));
  }
);

const claimsMore: ScriptedFailure = { kind: 'page-claims-more-results' };

it.each([
  ['listIssues', 'repository.issues'],
  ['listPullRequests', 'repository.pullRequests'],
  ['listProjectItems', 'repositoryOwner.projectV2.items'],
] as const)(
  'fails %s as a whole when a page claims more results than can be fetched',
  drivenAdapterIntegrationTests,
  async (operation, path) => {
    const observed = await runThroughEveryDriver(async (tester) => {
      tester.addProjectItem(tester.createIssue());
      tester.createPullRequest({ headRefName: 'claimed' });
      tester.failNextRequest(claimsMore, { operation });
      const results = [await tester.github[operation](), await tester.github[operation]()];
      return {
        results,
        requests: tester.requests().map(({ cost, failure }) => ({ cost, failure })),
      };
    });

    const [claimed, complete] = observed.results;
    expect(claimed).toMatchObject({
      ok: false,
      failure: {
        kind: 'incomplete-read',
        message: `${path}: GitHub announced a further page without its cursor`,
      },
      quota: { resource: 'graphql', graphqlCost: expect.any(Number) },
    });
    expect(claimed).not.toHaveProperty('value');
    expect(complete.ok).toBe(true);
    expect(observed.requests).toEqual([
      { cost: claimed.quota.graphqlCost, failure: claimsMore },
      { cost: claimed.quota.graphqlCost, failure: null },
    ]);
  }
);

it(
  'holds a page that claims more results for the next read of a list',
  drivenAdapterIntegrationTests,
  async () => {
    const observed = await runThroughEveryDriver(async (tester) => {
      tester.failNextRequest(claimsMore);
      return failureKinds([
        await tester.github.readRepository(),
        await tester.github.readRateLimit(),
        await tester.github.listProjectItems(),
        await tester.github.listProjectItems(),
      ]);
    });

    expect(observed).toEqual([null, null, 'incomplete-read', null]);
  }
);

it(
  'reports what an entry of a page left incomplete before the results the page claims',
  drivenAdapterIntegrationTests,
  async () => {
    const result = await runThroughEveryDriver(async (tester) => {
      const labels = Array.from({ length: 101 }, (_, index) => `label-${index}`);
      tester.createIssue({ labels });
      tester.failNextRequest(claimsMore);
      return tester.github.listIssues();
    });

    expect(result).toMatchObject({
      ok: false,
      failure: {
        kind: 'incomplete-read',
        message: 'repository.issues.nodes.0.labels: GitHub holds more entries than it returned',
      },
    });
  }
);
