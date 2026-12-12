import type { GitHubFailure } from '@wallpaperdb/github-sdk';
import { expect, it } from 'vitest';
import { type GitHubTester, runThroughEveryDriver } from '../src/index.js';
import { drivenAdapterIntegrationTests } from './helpers/tags.js';

const unspentFacts = {
  quota: {
    resource: 'core',
    limit: 5000,
    remaining: 5000,
    used: 0,
    resetAt: '2026-01-01T01:00:00.000Z',
    retryAfterSeconds: null,
    graphqlCost: null,
  },
  scopes: ['repo', 'project'],
};

/**
 * Opens pull requests #1 and #2, the second on the branch of the first, and pull request #3 on the
 * branch of the second, with stack #4 holding the first two.
 */
function openStack(tester: GitHubTester): void {
  const layers = ['layer-1', 'layer-2', 'layer-3'];
  layers.forEach((layer, index) => {
    tester.pushCommit(layer);
    tester.createPullRequest({ headRefName: layer, baseRefName: layers[index - 1] ?? 'main' });
  });
  tester.createStack([1, 2]);
}

interface Write {
  readonly operation: 'changePullRequestBase' | 'createStack' | 'addPullRequestsToStack';
  prepare(tester: GitHubTester): void;
  write(tester: GitHubTester): Promise<{ readonly ok: boolean }>;
  /** What a later read shows of the state the write changes. */
  written(tester: GitHubTester): Promise<unknown>;
  readonly failure: GitHubFailure;
  readonly before: unknown;
  readonly after: unknown;
}

const stackedNumbers = async (tester: GitHubTester, pullRequest: number) => {
  const read = await tester.github.readPullRequestStacks(pullRequest);
  return (
    read.ok && read.value.map(({ pull_requests }) => pull_requests.map(({ number }) => number))
  );
};

const writes: readonly Write[] = [
  {
    operation: 'changePullRequestBase',
    prepare: () => {},
    write: (tester) => tester.github.changePullRequestBase(3, 'main'),
    async written(tester) {
      const read = await tester.github.readPullRequest(3);
      return read.ok && read.value.baseRefName;
    },
    failure: {
      kind: 'validation-rejected',
      status: 422,
      message: 'Validation Failed',
      errors: [
        {
          resource: 'PullRequest',
          field: 'base',
          code: 'invalid',
          message: 'Cannot change the base branch of a closed pull request.',
          value: null,
        },
      ],
    },
    before: 'layer-2',
    after: 'main',
  },
  {
    operation: 'createStack',
    prepare: (tester) => tester.dissolveStack(4),
    write: (tester) => tester.github.createStack([1, 2]),
    written: (tester) => stackedNumbers(tester, 1),
    failure: {
      kind: 'validation-rejected',
      status: 422,
      message:
        "Pull requests must form a stack, where each PR's base ref is the previous PR's head ref",
      errors: [],
    },
    before: [],
    after: [[1, 2]],
  },
  {
    operation: 'addPullRequestsToStack',
    prepare: () => {},
    write: (tester) => tester.github.addPullRequestsToStack(4, [3]),
    written: (tester) => stackedNumbers(tester, 1),
    failure: {
      kind: 'validation-rejected',
      status: 409,
      message: 'Stack is currently being modified',
      errors: [],
    },
    before: [[1, 2]],
    after: [[1, 2, 3]],
  },
];

it.each(writes.map((write) => [write.operation, write] as const))(
  'rejects %s as GitHub does when the state changed underneath it, and writes nothing',
  drivenAdapterIntegrationTests,
  async (_operation, { prepare, write, written, failure, before, after }) => {
    const observed = await runThroughEveryDriver(async (tester) => {
      openStack(tester);
      prepare(tester);
      tester.failNextRequest({ kind: 'state-changed' });
      const rejected = await write(tester);
      const left = await written(tester);
      const repeated = await write(tester);
      return { rejected, left, repeated: repeated.ok, written: await written(tester) };
    });

    expect(observed).toEqual({
      rejected: { ok: false, failure, ...unspentFacts },
      left: before,
      repeated: true,
      written: after,
    });
  }
);

it(
  'records a write rejected because the state changed once, without a quota cost',
  drivenAdapterIntegrationTests,
  async () => {
    const requests = await runThroughEveryDriver(async (tester) => {
      openStack(tester);
      tester.failNextRequest({ kind: 'state-changed' }, { times: 3 });
      await tester.github.changePullRequestBase(3, 'main');
      await tester.github.createStack([1, 2]);
      await tester.github.addPullRequestsToStack(4, [3]);
      await tester.github.addPullRequestsToStack(4, [3]);
      return tester.requests();
    });

    const write = { api: 'rest', resource: 'core', at: '2026-01-01T00:00:00.000Z' };
    const rejected = { ...write, cost: 0, failure: { kind: 'state-changed' } };
    expect(requests).toEqual([
      { operation: 'changePullRequestBase', ...rejected },
      { operation: 'createStack', ...rejected },
      { operation: 'addPullRequestsToStack', ...rejected },
      { operation: 'addPullRequestsToStack', ...write, cost: 1, failure: null },
    ]);
  }
);

it(
  'holds a state change for the next write, and for the write a script names',
  drivenAdapterIntegrationTests,
  async () => {
    const observed = await runThroughEveryDriver(async (tester) => {
      openStack(tester);
      tester.failNextRequest({ kind: 'state-changed' }, { operation: 'addPullRequestsToStack' });
      tester.failNextRequest({ kind: 'state-changed' });
      const results = [
        await tester.github.readPullRequest(3),
        await tester.github.readPullRequestStacks(1),
        await tester.github.changePullRequestBase(3, 'main'),
        await tester.github.changePullRequestBase(3, 'layer-2'),
        await tester.github.addPullRequestsToStack(4, [3]),
        await tester.github.addPullRequestsToStack(4, [3]),
      ];
      return results.map((result) => (result.ok ? null : result.failure.kind));
    });

    expect(observed).toEqual([
      null,
      null,
      'validation-rejected',
      null,
      'validation-rejected',
      null,
    ]);
  }
);
