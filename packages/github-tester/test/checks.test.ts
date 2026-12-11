import type { CheckRun, StatusCheckRollup } from '@wallpaperdb/github-sdk';
import { expect, it } from 'vitest';
import { type GitHubTester, runThroughEveryDriver } from '../src/index.js';
import { commit, headTip } from './fixtures/new-pull-request.js';
import { drivenAdapterIntegrationTests } from './helpers/tags.js';

const web = 'https://github.com/octocat/demo';

const describeRejection = (error: unknown) =>
  error instanceof Error ? `${error.name}: ${error.message}` : String(error);

const openPullRequest = (tester: GitHubTester) =>
  tester.createPullRequest({ headRefName: 'use-the-sdk', headRefOid: headTip });

async function rollupOf(tester: GitHubTester, number: number): Promise<StatusCheckRollup | null> {
  const read = await tester.github.readPullRequest(number);
  if (!read.ok) throw new Error(`Pull request #${number} could not be read: ${read.failure.kind}`);
  return read.value.statusCheckRollup;
}

it(
  'reads the check runs and status contexts of a pull request’s head commit with every field through both drivers',
  drivenAdapterIntegrationTests,
  async () => {
    const observed = await runThroughEveryDriver(async (tester) => {
      const number = openPullRequest(tester);
      tester.advanceTime(60_000);
      const build = tester.startCheck(headTip, 'build');
      const lint = tester.startCheck(headTip, 'lint', {
        status: 'QUEUED',
        detailsUrl: 'https://ci.example/lint',
        externalId: 'lint-7',
      });
      const deploy = tester.setCommitStatus(headTip, 'ci/deploy', {
        state: 'PENDING',
        description: 'Deploying the preview.',
        targetUrl: 'https://deploy.example/7',
      });
      tester.advanceTime(60_000);
      tester.completeCheck(headTip, 'build', {
        conclusion: 'FAILURE',
        title: 'Build failed',
        summary: 'One task failed.',
        text: 'The compiler found an error.',
      });
      return { build, lint, deploy, rollup: await rollupOf(tester, number) };
    });

    expect(observed.rollup).toEqual({
      commit: commit(headTip),
      contexts: [
        {
          __typename: 'CheckRun',
          completedAt: '2026-01-01T00:02:00Z',
          conclusion: 'FAILURE',
          databaseId: 1,
          detailsUrl: `${web}/runs/1`,
          externalId: null,
          id: observed.build,
          name: 'build',
          permalink: `${web}/runs/1`,
          resourcePath: '/octocat/demo/runs/1',
          startedAt: '2026-01-01T00:01:00Z',
          status: 'COMPLETED',
          summary: 'One task failed.',
          text: 'The compiler found an error.',
          title: 'Build failed',
          url: `${web}/runs/1`,
        },
        {
          __typename: 'CheckRun',
          completedAt: null,
          conclusion: null,
          databaseId: 2,
          detailsUrl: 'https://ci.example/lint',
          externalId: 'lint-7',
          id: observed.lint,
          name: 'lint',
          permalink: `${web}/runs/2`,
          resourcePath: '/octocat/demo/runs/2',
          startedAt: '2026-01-01T00:01:00Z',
          status: 'QUEUED',
          summary: null,
          text: null,
          title: null,
          url: `${web}/runs/2`,
        },
        {
          __typename: 'StatusContext',
          avatarUrl: 'https://avatars.githubusercontent.com/octocat',
          context: 'ci/deploy',
          createdAt: '2026-01-01T00:01:00Z',
          description: 'Deploying the preview.',
          id: observed.deploy,
          state: 'PENDING',
          targetUrl: 'https://deploy.example/7',
          updatedAt: '2026-01-01T00:01:00Z',
        },
      ],
      id: `SCR_${headTip}`,
      state: 'FAILURE',
    });
    expect(new Set([observed.build, observed.lint, observed.deploy]).size).toBe(3);
  }
);

it(
  'starts a new commit on a pull request’s head with no rollup until a check is added to it',
  drivenAdapterIntegrationTests,
  async () => {
    const observed = await runThroughEveryDriver(async (tester) => {
      const number = openPullRequest(tester);
      const before = await rollupOf(tester, number);
      tester.startCheck(headTip, 'build');
      const checked = await rollupOf(tester, number);
      const pushed = tester.pushCommit('use-the-sdk');
      const afterPush = await rollupOf(tester, number);
      tester.setCommitStatus(pushed, 'ci/deploy');
      const afterStatus = await rollupOf(tester, number);
      return { pushed, before, checked, afterPush, afterStatus };
    });

    expect(observed).toMatchObject({
      before: null,
      checked: { commit: { oid: headTip }, contexts: [{ name: 'build' }] },
      afterPush: null,
      afterStatus: {
        commit: { oid: observed.pushed },
        contexts: [{ context: 'ci/deploy', state: 'SUCCESS', description: null, targetUrl: null }],
      },
    });
  }
);

it(
  'attaches a check named by a branch to the commit the branch points at',
  drivenAdapterIntegrationTests,
  async () => {
    const observed = await runThroughEveryDriver(async (tester) => {
      const number = openPullRequest(tester);
      tester.startCheck('use-the-sdk', 'build');
      tester.completeCheck('use-the-sdk', 'build');
      tester.setCommitStatus('use-the-sdk', 'ci/deploy');
      return rollupOf(tester, number);
    });

    expect(observed).toMatchObject({
      commit: { oid: headTip },
      contexts: [
        { name: 'build', status: 'COMPLETED', conclusion: 'SUCCESS' },
        { context: 'ci/deploy' },
      ],
    });
  }
);

const conclusions: NonNullable<CheckRun['conclusion']>[] = [
  'ACTION_REQUIRED',
  'TIMED_OUT',
  'CANCELLED',
  'FAILURE',
  'SUCCESS',
  'NEUTRAL',
  'SKIPPED',
  'STARTUP_FAILURE',
  'STALE',
];

it('completes a check with any conclusion GitHub has', drivenAdapterIntegrationTests, async () => {
  const observed = await runThroughEveryDriver(async (tester) => {
    const number = openPullRequest(tester);
    for (const conclusion of conclusions) {
      tester.startCheck(headTip, conclusion);
      tester.completeCheck(headTip, conclusion, { conclusion });
    }
    return rollupOf(tester, number);
  });

  expect(observed?.contexts).toMatchObject(
    conclusions.map((conclusion) => ({
      name: conclusion,
      status: 'COMPLETED',
      conclusion,
      completedAt: '2026-01-01T00:00:00Z',
    }))
  );
});

type Check = (tester: GitHubTester) => void;

const running: Check = (tester) => tester.startCheck(headTip, 'running');
const queued: Check = (tester) => tester.startCheck(headTip, 'queued', { status: 'QUEUED' });
const concluded =
  (conclusion: NonNullable<CheckRun['conclusion']>): Check =>
  (tester) => {
    tester.startCheck(headTip, conclusion);
    tester.completeCheck(headTip, conclusion, { conclusion });
  };
const status =
  (state: 'EXPECTED' | 'ERROR' | 'FAILURE' | 'PENDING' | 'SUCCESS'): Check =>
  (tester) =>
    tester.setCommitStatus(headTip, `status/${state}`, { state });

it.each<[string, readonly Check[], StatusCheckRollup['state']]>([
  [
    'succeeded, was neutral or was skipped',
    ['SUCCESS', 'NEUTRAL', 'SKIPPED'].map((c) => concluded(c as 'SUCCESS')),
    'SUCCESS',
  ],
  ['succeeded beside a successful status', [concluded('SUCCESS'), status('SUCCESS')], 'SUCCESS'],
  ['is still running', [concluded('SUCCESS'), running], 'PENDING'],
  ['is still queued', [status('SUCCESS'), queued], 'PENDING'],
  ['is a pending status', [concluded('SUCCESS'), status('PENDING')], 'PENDING'],
  ['is an expected status', [status('SUCCESS'), status('EXPECTED')], 'PENDING'],
  ['failed while another is running', [running, concluded('FAILURE')], 'FAILURE'],
  ['is a failed status beside a pending one', [status('PENDING'), status('FAILURE')], 'FAILURE'],
  ['is a status in error', [status('SUCCESS'), status('ERROR')], 'FAILURE'],
  ['timed out', [concluded('TIMED_OUT')], 'FAILURE'],
  ['was cancelled', [concluded('CANCELLED')], 'FAILURE'],
  ['requires action', [concluded('ACTION_REQUIRED')], 'FAILURE'],
  ['failed to start', [concluded('STARTUP_FAILURE')], 'FAILURE'],
  ['went stale', [concluded('STALE')], 'FAILURE'],
])(
  'rolls a commit up as its checks when one %s',
  drivenAdapterIntegrationTests,
  async (_case, checks, state) => {
    const observed = await runThroughEveryDriver(async (tester) => {
      const number = openPullRequest(tester);
      for (const check of checks) check(tester);
      return rollupOf(tester, number);
    });

    expect(observed?.state).toBe(state);
  }
);

it(
  'runs a check anew, in its place, when it is started again',
  drivenAdapterIntegrationTests,
  async () => {
    const observed = await runThroughEveryDriver(async (tester) => {
      const number = openPullRequest(tester);
      const first = tester.startCheck(headTip, 'build');
      tester.completeCheck(headTip, 'build', { conclusion: 'FAILURE', title: 'Build failed' });
      tester.startCheck(headTip, 'lint');
      tester.advanceTime(60_000);
      const second = tester.startCheck(headTip, 'build');
      return { first, second, rollup: await rollupOf(tester, number) };
    });

    expect(observed.second).not.toBe(observed.first);
    expect(observed.rollup).toMatchObject({
      contexts: [
        {
          id: observed.second,
          name: 'build',
          status: 'IN_PROGRESS',
          conclusion: null,
          completedAt: null,
          startedAt: '2026-01-01T00:01:00Z',
          title: null,
        },
        { name: 'lint' },
      ],
      state: 'PENDING',
    });
  }
);

it(
  'replaces a commit status, in its place, when its context is set again',
  drivenAdapterIntegrationTests,
  async () => {
    const observed = await runThroughEveryDriver(async (tester) => {
      const number = openPullRequest(tester);
      const first = tester.setCommitStatus(headTip, 'ci/deploy', {
        state: 'PENDING',
        description: 'Deploying.',
      });
      tester.setCommitStatus(headTip, 'ci/license');
      tester.advanceTime(60_000);
      const second = tester.setCommitStatus(headTip, 'ci/deploy', { state: 'FAILURE' });
      return { first, second, rollup: await rollupOf(tester, number) };
    });

    expect(observed.second).not.toBe(observed.first);
    expect(observed.rollup).toMatchObject({
      contexts: [
        {
          id: observed.second,
          context: 'ci/deploy',
          state: 'FAILURE',
          description: null,
          createdAt: '2026-01-01T00:01:00Z',
        },
        { context: 'ci/license', createdAt: '2026-01-01T00:00:00Z' },
      ],
      state: 'FAILURE',
    });
  }
);

it(
  'keeps a check run and a commit status of the same name apart',
  drivenAdapterIntegrationTests,
  async () => {
    const observed = await runThroughEveryDriver(async (tester) => {
      const number = openPullRequest(tester);
      tester.startCheck(headTip, 'build');
      tester.setCommitStatus(headTip, 'build', { state: 'PENDING' });
      tester.completeCheck(headTip, 'build');
      return rollupOf(tester, number);
    });

    expect(observed).toMatchObject({
      contexts: [
        { __typename: 'CheckRun', name: 'build', conclusion: 'SUCCESS' },
        { __typename: 'StatusContext', context: 'build', state: 'PENDING' },
      ],
    });
  }
);

it(
  'keeps the rollup of the head a pull request had when it was merged',
  drivenAdapterIntegrationTests,
  async () => {
    const observed = await runThroughEveryDriver(async (tester) => {
      const number = openPullRequest(tester);
      tester.startCheck(headTip, 'build');
      tester.completeCheck(headTip, 'build');
      tester.mergePullRequest(number);
      tester.pushCommit('use-the-sdk');
      return rollupOf(tester, number);
    });

    expect(observed).toMatchObject({
      commit: { oid: headTip },
      contexts: [{ name: 'build' }],
      state: 'SUCCESS',
    });
  }
);

it(
  'fails a read as incomplete, through both drivers, when a head commit has more checks than GitHub serves at once',
  drivenAdapterIntegrationTests,
  async () => {
    const observed = await runThroughEveryDriver(async (tester) => {
      const number = openPullRequest(tester);
      for (let index = 0; index < 100; index += 1) tester.startCheck(headTip, `check-${index}`);
      const complete = await tester.github.readPullRequest(number);
      tester.setCommitStatus(headTip, 'one-too-many');
      return { complete: complete.ok, incomplete: await tester.github.readPullRequests([number]) };
    });

    expect(observed.complete).toBe(true);
    expect(observed.incomplete).toMatchObject({
      ok: false,
      failure: {
        kind: 'incomplete-read',
        message:
          'repository.pullRequest0.statusCheckRollup.contexts: GitHub holds more entries than it returned',
      },
    });
  }
);

it(
  'reads the rollup of each pull request of a list and of a read of many',
  drivenAdapterIntegrationTests,
  async () => {
    const observed = await runThroughEveryDriver(async (tester) => {
      const checked = openPullRequest(tester);
      const unchecked = tester.createPullRequest({ headRefName: 'unchecked' });
      tester.startCheck(headTip, 'build');
      const listed = await tester.github.listPullRequests();
      const found = await tester.github.readIssuesAndPullRequests({
        pullRequests: [unchecked, checked],
      });
      return {
        listed: listed.ok && listed.value.pullRequests.map((read) => read.statusCheckRollup),
        found:
          found.ok && found.value.pullRequests.map((read) => read.pullRequest?.statusCheckRollup),
      };
    });

    const rollup = { contexts: [{ name: 'build' }], state: 'PENDING' };
    expect(observed).toMatchObject({ listed: [rollup, null], found: [null, rollup] });
  }
);

it.each<[string, (tester: GitHubTester) => unknown, string]>([
  [
    'completing a check that was never started',
    (tester) => tester.completeCheck(headTip, 'build'),
    `RangeError: Commit ${headTip} has no check run named build.`,
  ],
  [
    'starting a check on a commit the repository does not have',
    (tester) => tester.startCheck('dddddddddddddddddddddddddddddddddddddddd', 'build'),
    'RangeError: The simulated repository has no branch or commit dddddddddddddddddddddddddddddddddddddddd.',
  ],
  [
    'setting a status on a branch the repository does not have',
    (tester) => tester.setCommitStatus('gone', 'ci/deploy'),
    'RangeError: The simulated repository has no branch or commit gone.',
  ],
])('refuses %s', drivenAdapterIntegrationTests, async (_case, use, message) => {
  const rejection = await runThroughEveryDriver(async (tester) => {
    openPullRequest(tester);
    try {
      return use(tester);
    } catch (error) {
      return describeRejection(error);
    }
  });

  expect(rejection).toBe(message);
});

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
