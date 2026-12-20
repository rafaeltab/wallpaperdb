import type { GitHub, GitHubFailure } from '@wallpaperdb/github-sdk';
import { describe, expect, it } from 'vitest';
import { type GitHubTester, runThroughEveryDriver } from '../../src/index.js';
import { coreFacts, openChain } from '../helpers/stacks.js';
import { drivenAdapterIntegrationTests } from '../helpers/tags.js';

const notAChain =
  "Pull requests must form a stack, where each PR's base ref is the previous PR's head ref";

const describeRejection = (error: unknown) =>
  error instanceof Error ? `${error.name}: ${error.message}` : String(error);

function rejected(status: number, message: string, errors: unknown[] = []) {
  return { ok: false, failure: { kind: 'validation-rejected', status, message, errors } };
}

const missing = (numbers: readonly number[]): GitHubFailure => ({
  kind: 'validation-rejected',
  status: 422,
  message: 'Validation Failed',
  errors: [
    { resource: 'Stack', field: 'pull_requests', code: 'missing', message: null, value: numbers },
  ],
});

describe('stack rejections', drivenAdapterIntegrationTests, () => {
  it.each<[string, readonly number[], GitHubFailure]>([
    [
      'one pull request',
      [1],
      {
        kind: 'validation-rejected',
        status: 422,
        message:
          'Invalid request.\n\nInvalid property /pull_requests: 2 items required; only 1 was supplied.',
        errors: [],
      },
    ],
    [
      'no pull request',
      [],
      {
        kind: 'validation-rejected',
        status: 422,
        message:
          'Invalid request.\n\nInvalid property /pull_requests: 2 items required; only 0 were supplied.',
        errors: [],
      },
    ],
    ['a pull request GitHub does not have', [1, 999, 998], missing([999, 998])],
    [
      'a closed pull request',
      [3, 4],
      {
        kind: 'validation-rejected',
        status: 422,
        message: 'Pull request #4 is closed',
        errors: [],
      },
    ],
    [
      'pull requests that are not based on one another in the order given',
      [2, 1],
      { kind: 'validation-rejected', status: 422, message: notAChain, errors: [] },
    ],
  ])(
    'rejects a stack of %s as GitHub does, and stacks nothing',
    async (_case, pullRequests, failure) => {
      const observed = await runThroughEveryDriver(async (tester) => {
        openChain(tester);
        tester.closePullRequest(4);
        const result = await tester.github.createStack(pullRequests);
        return { result, stacks: await tester.github.readPullRequestStacks(1) };
      });

      expect(observed.result).toEqual({ ok: false, failure, ...coreFacts });
      expect(observed.stacks).toMatchObject({ ok: true, value: [] });
    }
  );

  it.each([
    ['a pull request', [2, 3], 'Pull request #2 is already part of a stack'],
    ['pull requests', [1, 2], 'Pull requests #1, #2 are already part of a stack'],
  ])(
    'rejects a stack of %s already in a stack, whether creating one or adding to one',
    async (_case, pullRequests, message) => {
      const observed = await runThroughEveryDriver(async (tester) => {
        openChain(tester);
        const stack = tester.createStack([1, 2]);
        return {
          created: await tester.github.createStack(pullRequests),
          added: await tester.github.addPullRequestsToStack(stack, pullRequests),
        };
      });

      expect(observed.created).toMatchObject(rejected(422, message));
      expect(observed.added).toMatchObject(rejected(422, message));
    }
  );

  it.each<[string, number, readonly number[], GitHubFailure]>([
    [
      'no pull request',
      5,
      [],
      {
        kind: 'validation-rejected',
        status: 422,
        message:
          'Invalid request.\n\nInvalid property /pull_requests: 1 item required; only 0 were supplied.',
        errors: [],
      },
    ],
    [
      'a stack GitHub does not have',
      6,
      [3],
      { kind: 'not-found', status: 404, message: 'Not Found' },
    ],
    [
      'the number of a pull request as the stack',
      1,
      [3],
      { kind: 'not-found', status: 404, message: 'Not Found' },
    ],
    ['a pull request GitHub does not have', 5, [999], missing([999])],
    [
      'a closed pull request',
      5,
      [4],
      {
        kind: 'validation-rejected',
        status: 422,
        message: 'Pull request #4 is closed',
        errors: [],
      },
    ],
    [
      'a pull request that is not based on the top of the stack',
      5,
      [3],
      { kind: 'validation-rejected', status: 422, message: notAChain, errors: [] },
    ],
  ])(
    'rejects an addition of %s as GitHub does, and adds nothing',
    async (_case, stack, pullRequests, failure) => {
      const observed = await runThroughEveryDriver(async (tester) => {
        openChain(tester);
        tester.updatePullRequest(3, { baseRefName: 'main' });
        tester.closePullRequest(4);
        tester.createStack([1, 2]);
        const result = await tester.github.addPullRequestsToStack(stack, pullRequests);
        return { result, stacks: await tester.github.readPullRequestStacks(1) };
      });

      expect(observed.result).toEqual({ ok: false, failure, ...coreFacts });
      expect(observed.stacks).toMatchObject({
        ok: true,
        value: [{ number: 5, pull_requests: [{ number: 1 }, { number: 2 }] }],
      });
    }
  );

  it('rejects a change of the base of a pull request while a stack holds it', async () => {
    const observed = await runThroughEveryDriver(async (tester) => {
      openChain(tester);
      const stack = tester.createStack([1, 2]);
      const stacked = [
        await tester.github.changePullRequestBase(1, 'aside'),
        await tester.github.changePullRequestBase(2, 'main'),
        await tester.github.changePullRequestBase(1, 'main'),
      ];
      tester.dissolveStack(stack);
      return { stacked, dissolved: await tester.github.changePullRequestBase(2, 'main') };
    });

    const failure = {
      kind: 'validation-rejected',
      status: 422,
      message: 'Validation Failed',
      errors: [
        {
          resource: 'PullRequest',
          field: 'base',
          code: 'invalid',
          message: 'Cannot change the base branch because the pull request is part of a stack.',
          value: null,
        },
      ],
    };
    expect(observed.stacked).toMatchObject([
      { ok: false, failure },
      { ok: false, failure },
      { ok: false, failure },
    ]);
    expect(observed.dissolved).toMatchObject({ ok: true, value: { base: { ref: 'main' } } });
  });

  it.each<[string, (tester: GitHubTester) => void, string]>([
    [
      'a stack of a pull request the repository does not have',
      (tester) => tester.createStack([1, 9]),
      'The simulated repository has no pull request #9.',
    ],
    [
      'a stack of no pull request',
      (tester) => tester.createStack([]),
      'A stack holds at least one pull request.',
    ],
    [
      'an addition to a stack the repository does not have',
      (tester) => tester.addToStack(9, [3]),
      'The simulated repository has no stack #9.',
    ],
    [
      'an addition of a pull request the repository does not have',
      (tester) => tester.addToStack(5, [9]),
      'The simulated repository has no pull request #9.',
    ],
    [
      'the end of a stack the repository does not have',
      (tester) => tester.dissolveStack(9),
      'The simulated repository has no stack #9.',
    ],
  ])('refuses to script %s', async (_case, statement, message) => {
    const observed = await runThroughEveryDriver(async (tester) => {
      openChain(tester);
      tester.createStack([1, 2]);
      try {
        statement(tester);
        return 'accepted';
      } catch (error) {
        return describeRejection(error);
      }
    });

    expect(observed).toBe(`RangeError: ${message}`);
  });

  it.each<[string, (github: GitHub) => Promise<unknown>, string]>([
    [
      'the stacks of a pull request number that is not positive',
      (github) => github.readPullRequestStacks(0),
      'A pull request number is a positive integer, not 0.',
    ],
    [
      'stacks read in pages of more than a hundred',
      (github) => github.readPullRequestStacks(1, { pageSize: 101 }),
      'A page holds between 1 and 100 entries, not 101.',
    ],
    [
      'a stack of a pull request number that is not whole',
      (github) => github.createStack([1, 1.5]),
      'A pull request number is a positive integer, not 1.5.',
    ],
    [
      'an addition to a stack number that is not positive',
      (github) => github.addPullRequestsToStack(0, [3]),
      'A stack number is a positive integer, not 0.',
    ],
    [
      'an addition of a pull request number that is not positive',
      (github) => github.addPullRequestsToStack(5, [-1]),
      'A pull request number is a positive integer, not -1.',
    ],
  ])('refuses %s before any request is made', async (_case, call, message) => {
    const observed = await runThroughEveryDriver(async (tester) => ({
      rejection: await call(tester.github).catch(describeRejection),
      requests: tester.requests(),
    }));

    expect(observed).toEqual({ rejection: `RangeError: ${message}`, requests: [] });
  });
});
