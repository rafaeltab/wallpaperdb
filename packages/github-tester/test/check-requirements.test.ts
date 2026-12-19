import { expect, it } from 'vitest';
import { type GitHubTester, runThroughEveryDriver } from '../src/index.js';
import { headTip } from './fixtures/new-pull-request.js';
import { drivenAdapterIntegrationTests } from './helpers/tags.js';

const describeRejection = (error: unknown) =>
  error instanceof Error ? `${error.name}: ${error.message}` : String(error);

const openPullRequest = (tester: GitHubTester) =>
  tester.createPullRequest({ headRefName: 'use-the-sdk', headRefOid: headTip });

it(
  'reads whether each check is required of a pull request, by the branch it is based on, in one request',
  drivenAdapterIntegrationTests,
  async () => {
    const observed = await runThroughEveryDriver(async (tester) => {
      const onMain = openPullRequest(tester);
      const onRelease = tester.createPullRequest({
        headRefName: 'backport',
        baseRefName: 'release',
      });
      const build = tester.startCheck(headTip, 'build');
      const lint = tester.startCheck(headTip, 'lint');
      const deploy = tester.setCommitStatus(headTip, 'ci/deploy');
      tester.requireCheck('main', 'build');
      tester.requireCheck('main', 'ci/deploy');
      tester.requireCheck('release', 'lint');
      const result = await tester.github.readCheckRequirements([
        { id: build, pullRequest: onMain },
        { id: lint, pullRequest: onMain },
        { id: deploy, pullRequest: onMain },
        { id: build, pullRequest: onRelease },
        { id: lint, pullRequest: onRelease },
      ]);
      return { build, lint, deploy, result, requests: tester.requests() };
    });

    const { build, lint, deploy } = observed;
    expect(observed.result).toEqual({
      ok: true,
      value: [
        { id: build, pullRequest: 1, isRequired: true },
        { id: lint, pullRequest: 1, isRequired: false },
        { id: deploy, pullRequest: 1, isRequired: true },
        { id: build, pullRequest: 2, isRequired: false },
        { id: lint, pullRequest: 2, isRequired: true },
      ],
      quota: {
        resource: 'graphql',
        limit: 5000,
        remaining: 4999,
        used: 1,
        resetAt: '2026-01-01T01:00:00.000Z',
        retryAfterSeconds: null,
        graphqlCost: 1,
      },
      scopes: ['repo', 'project'],
    });
    expect(observed.requests).toMatchObject([
      { operation: 'readCheckRequirements', api: 'graphql', cost: 1, failure: null },
    ]);
  }
);

it(
  'requires a check of a pull request once its base changes to a branch that requires it',
  drivenAdapterIntegrationTests,
  async () => {
    const observed = await runThroughEveryDriver(async (tester) => {
      const number = openPullRequest(tester);
      const id = tester.startCheck(headTip, 'build');
      tester.requireCheck('release', 'build');
      const before = await tester.github.readCheckRequirements([{ id, pullRequest: number }]);
      tester.updatePullRequest(number, { baseRefName: 'release' });
      const after = await tester.github.readCheckRequirements([{ id, pullRequest: number }]);
      return [before, after].map((read) => read.ok && read.value[0].isRequired);
    });

    expect(observed).toEqual([false, true]);
  }
);

it(
  'reports no requirement for a check or a pull request the repository does not have, without hiding the others',
  drivenAdapterIntegrationTests,
  async () => {
    const observed = await runThroughEveryDriver(async (tester) => {
      const number = openPullRequest(tester);
      const build = tester.startCheck(headTip, 'build');
      tester.requireCheck('main', 'build');
      const read = await tester.github.readCheckRequirements([
        { id: 'CR_gone', pullRequest: number },
        { id: build, pullRequest: number },
        { id: build, pullRequest: 999 },
        { id: 'PR_1', pullRequest: number },
      ]);
      return read.ok ? read.value.map(({ isRequired }) => isRequired) : read.failure;
    });

    expect(observed).toEqual([null, true, null, null]);
  }
);

it(
  'lists what a read of check requirements did not find before a scripted error, as GitHub places them',
  drivenAdapterIntegrationTests,
  async () => {
    const observed = await runThroughEveryDriver(async (tester) => {
      const number = openPullRequest(tester);
      const build = tester.startCheck(headTip, 'build');
      const deploy = tester.setCommitStatus(headTip, 'ci/deploy');
      tester.failNextRequest({
        kind: 'graphql-errors',
        errors: [{ type: 'INTERNAL', message: 'Something went wrong' }],
      });
      return tester.github.readCheckRequirements([
        { id: build, pullRequest: number },
        { id: 'CR_gone', pullRequest: number },
        { id: build, pullRequest: 999 },
        { id: deploy, pullRequest: 998 },
      ]);
    });

    expect(observed).toMatchObject({
      ok: false,
      failure: {
        kind: 'graphql-errors',
        errors: [
          {
            type: 'NOT_FOUND',
            message: "Could not resolve to a node with the global id of 'CR_gone'",
            path: ['check1'],
            locations: [{ line: 11, column: 3 }],
          },
          {
            type: 'NOT_FOUND',
            message: "Could not resolve to a pull request with the number of '999'",
            path: ['check2', 'isRequired'],
            locations: [{ line: 23, column: 7 }],
          },
          {
            type: 'NOT_FOUND',
            message: "Could not resolve to a pull request with the number of '998'",
            path: ['check3', 'isRequired'],
            locations: [{ line: 35, column: 7 }],
          },
          { type: 'INTERNAL', message: 'Something went wrong' },
        ],
      },
    });
  }
);

it.each<[string, readonly { id: string; pullRequest: number }[], string]>([
  ['no check', [], 'Reading check requirements needs at least one check.'],
  ['a check without an id', [{ id: '', pullRequest: 1 }], 'A check id is not empty.'],
  [
    'an invalid pull request number',
    [{ id: 'CR_1', pullRequest: 1.5 }],
    'A pull request number is a positive integer, not 1.5.',
  ],
])(
  'rejects a read of check requirements given %s, through both drivers, without a request',
  drivenAdapterIntegrationTests,
  async (_given, checks, message) => {
    const observed = await runThroughEveryDriver(async (tester) => ({
      rejection: await tester.github.readCheckRequirements(checks).catch(describeRejection),
      requests: tester.requests().length,
    }));

    expect(observed).toEqual({ rejection: `RangeError: ${message}`, requests: 0 });
  }
);
