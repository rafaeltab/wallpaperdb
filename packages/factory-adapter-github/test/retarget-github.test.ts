import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  drivenAdapterIntegrationTests,
  rebaseHostingContract,
  receivedWrites,
} from '@wallpaperdb/factory-test-fixtures';
import type { GitHub } from '@wallpaperdb/github-sdk';
import { type GitHubTester, httpDriver, type ScriptedFailure } from '@wallpaperdb/github-tester';
import { Effect } from 'effect';
import { describe, expect, it } from 'vitest';
import { githubRebaseHosting, githubRequests } from '../src/index.js';
import { withSimulatedGitHub } from './fixtures/github-reads.js';
import { losingFirstWrite, lostAnswers, undecodableAnswer } from './fixtures/github-writes.js';

const sha = (char: string) => char.repeat(40);
const originalTarget = 'release/2.0+hotfix';
const noon = '2026-11-07T12:00:00Z';
const toMain = {
  pr: 42,
  branch: 'topic+checks',
  head: sha('a'),
  previousTarget: originalTarget,
  target: 'main',
  destinationHead: sha('b'),
};
const back = { ...toMain, previousTarget: 'main', target: originalTarget };
const patched = (pullRequest: number, base: string) => ({
  method: 'PATCH',
  path: `/repos/rafaeltab/wallpaperdb/pulls/${pullRequest}`,
  body: { base },
});

interface Fixture {
  readonly github: GitHubTester;
  readonly hosting: ReturnType<typeof githubRebaseHosting>;
  readonly requests: ReturnType<typeof githubRequests>;
  readonly retarget: (comparison: typeof toMain) => Promise<boolean>;
  readonly target: () => Promise<string | undefined>;
  readonly whilePacing: (change: () => void) => void;
}

async function withRebaseHosting(
  work: (fixture: Fixture) => Promise<void>,
  reached: (github: GitHub) => GitHub = (github) => github
) {
  const directory = await mkdtemp(join(tmpdir(), 'factory-retarget-'));
  const stop = new AbortController();
  try {
    await withSimulatedGitHub(
      noon,
      async (github) => {
        github.forceMoveBranch(originalTarget, sha('e'));
        github.createPullRequest({
          number: 42,
          headRefName: toMain.branch,
          headRefOid: toMain.head,
          baseRefName: originalTarget,
        });
        github.forceMoveBranch(originalTarget, sha('f'));
        github.updatePullRequest(42, { baseRefName: 'main' });
        github.updatePullRequest(42, { baseRefName: originalTarget });
        github.forceMoveBranch(originalTarget, sha('b'));
        github.setDefaultBranch({ name: 'main', tip: sha('b') });
        github.createPullRequest({
          number: 43,
          headRefName: originalTarget,
          headRefOid: sha('b'),
          baseRefName: 'main',
        });
        github.createPullRequest({ number: 44, headRefName: 'other', baseRefName: 'main' });
        for (const resource of ['core', 'graphql']) github.setQuota(resource, { limit: 7200 });
        let now = Date.parse(noon);
        let changeWhilePacing = () => {};
        const requests = githubRequests({
          project: directory,
          github: reached(github.github),
          directory: join(directory, 'state'),
          signal: stop.signal,
          clock: {
            now: () => now,
            wait: async (delay) => {
              now += delay;
              github.advanceTime(delay);
              changeWhilePacing();
            },
          },
        });
        const hosting = githubRebaseHosting(requests);
        try {
          await work({
            github,
            hosting,
            requests,
            retarget: (comparison) => Effect.runPromise(hosting.retarget(comparison)),
            target: async () => {
              const read = await github.github.readPullRequest(42);
              return read.ok ? read.value.baseRefName : undefined;
            },
            whilePacing: (change) => {
              changeWhilePacing = change;
            },
          });
        } finally {
          stop.abort();
          await requests.drain();
        }
      },
      httpDriver()
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

describe('GitHub rebase hosting contract', drivenAdapterIntegrationTests, () => {
  rebaseHostingContract((exercise) =>
    withRebaseHosting(({ github, hosting }) =>
      exercise({
        host: hosting,
        pr: 42,
        head: toMain.head,
        previousHead: sha('f'),
        originalTarget,
        hideEarlierHistory: async () => {
          for (let pushed = 0; pushed < 50; pushed++) {
            github.forceMoveBranch(originalTarget, sha('f'));
            github.forceMoveBranch(originalTarget, sha('b'));
          }
        },
      })
    )
  );
});

it(
  'checks destination PR identity through the production request budget',
  drivenAdapterIntegrationTests,
  () =>
    withRebaseHosting(async ({ hosting }) => {
      expect(
        await Effect.runPromise(hosting.observeComparison(42, originalTarget, 43))
      ).toMatchObject({ topic: { target: originalTarget }, destinationHead: sha('b') });
      expect(
        await Effect.runPromise(hosting.observeComparison(42, originalTarget, 44))
      ).toMatchObject({ destinationHead: undefined });
    })
);

it('sends each retarget once, a second apart', drivenAdapterIntegrationTests, () =>
  withRebaseHosting(async ({ github, retarget, target }) => {
    expect(await retarget(toMain)).toBe(true);
    expect(await target()).toBe('main');
    expect(await retarget(back)).toBe(true);
    expect(await target()).toBe(originalTarget);

    expect(receivedWrites(github)).toEqual([patched(42, 'main'), patched(42, originalTarget)]);
    const [first, second] = github
      .requests()
      .filter(({ operation }) => operation === 'changePullRequestBase');
    expect(Date.parse(second.at) - Date.parse(first.at)).toBeGreaterThanOrEqual(1000);
  })
);

it.each<{ name: string; change: (github: GitHubTester) => void }>([
  { name: 'was pushed', change: (github) => github.forceMoveBranch(toMain.branch, sha('c')) },
  {
    name: 'has another target',
    change: (github) => github.updatePullRequest(42, { baseRefName: 'external' }),
  },
  { name: 'was closed', change: (github) => github.closePullRequest(42) },
  {
    name: 'has a moved destination',
    change: (github) => github.setDefaultBranch({ name: 'main', tip: sha('d') }),
  },
])(
  'sends no retarget when the pull request $name since it was compared',
  drivenAdapterIntegrationTests,
  ({ change }) =>
    withRebaseHosting(async ({ github, retarget }) => {
      change(github);
      expect(await retarget(toMain)).toBe(false);
      expect(receivedWrites(github)).toEqual([]);
    })
);

it('preserves an external retarget during mutation pacing', drivenAdapterIntegrationTests, () =>
  withRebaseHosting(async ({ github, retarget, target, whilePacing }) => {
    expect(await retarget(toMain)).toBe(true);
    whilePacing(() => github.updatePullRequest(42, { baseRefName: 'external' }));

    expect(await retarget(back)).toBe(false);

    expect(await target()).toBe('external');
    expect(receivedWrites(github)).toEqual([patched(42, 'main')]);
  })
);

it.each<{ name: string; refuse: (github: GitHubTester) => void; status?: number }>([
  {
    name: 'is in a stack',
    refuse: (github) => void github.createStack([43, 42]),
    status: 422,
  },
  ...(
    [
      { kind: 'state-changed' },
      { kind: 'http-status', status: 401 },
      { kind: 'http-status', status: 403 },
      { kind: 'http-status', status: 404 },
      { kind: 'http-status', status: 502 },
      { kind: 'secondary-rate-limit', retryAfterSeconds: 5 },
      { kind: 'unavailable' },
    ] satisfies ScriptedFailure[]
  ).map((failure) => ({
    name: `meets ${JSON.stringify(failure)}`,
    refuse: (github: GitHubTester) =>
      github.failNextRequest(failure, { operation: 'changePullRequestBase' }),
  })),
])(
  'reports a retarget GitHub did not apply when the pull request $name',
  drivenAdapterIntegrationTests,
  ({ refuse }) =>
    withRebaseHosting(async ({ github, retarget, target }) => {
      refuse(github);

      await expect(retarget(toMain)).rejects.toMatchObject({
        operation: 'retarget-rebase-pull',
        cause: { message: 'GitHub request failed' },
      });

      expect(await target()).toBe(originalTarget);
      expect(receivedWrites(github)).toEqual([patched(42, 'main')]);
    })
);

it.each(lostAnswers)(
  'does not repeat an applied retarget whose answer was lost to $kind',
  drivenAdapterIntegrationTests,
  (failure) =>
    withRebaseHosting(
      async ({ github, hosting, retarget }) => {
        await expect(retarget(toMain)).rejects.toMatchObject({
          operation: 'retarget-rebase-pull',
        });

        expect(await Effect.runPromise(hosting.observe(42))).toMatchObject({ target: 'main' });
        expect(await retarget(toMain)).toBe(false);
        expect(receivedWrites(github)).toEqual([patched(42, 'main')]);
      },
      (github) => losingFirstWrite(github, failure)
    )
);

it('accepts a retarget whose answer cannot be decoded', drivenAdapterIntegrationTests, () =>
  withRebaseHosting(
    async ({ github, retarget, target }) => {
      expect(await retarget(toMain)).toBe(true);
      expect(await target()).toBe('main');
      expect(receivedWrites(github)).toEqual([patched(42, 'main')]);
    },
    (github) => losingFirstWrite(github, undecodableAnswer)
  )
);
