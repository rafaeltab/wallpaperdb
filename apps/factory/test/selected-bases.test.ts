import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { Effect } from 'effect';
import { expect, it } from 'vitest';
import { githubIssues } from '../src/adapters/github/index.js';
import { protocol } from './fixtures/setup.js';
import { drivenAdapterIntegrationTests } from './helpers/tags.js';

it(
  'uses freshly fetched origin/main for empty inclusion despite an unrelated configured pin',
  drivenAdapterIntegrationTests,
  async () => {
    const host = await protocol();
    const git = (...args: string[]) =>
      execFileSync('git', ['-C', host.repository, ...args], { encoding: 'utf8' }).trim();
    try {
      git('remote', 'add', 'origin', host.repository);
      git(
        '-c',
        'user.name=Test',
        '-c',
        'user.email=test@example.invalid',
        'commit',
        '--allow-empty',
        '-m',
        'new main'
      );
      const current = git('rev-parse', 'HEAD');
      const issues = githubIssues({
        project: host.repository,
        base: 'f'.repeat(40),
        prBase: 'historical/pin',
        prerequisites: [],
        read: host.readGitHub,
      });
      expect(
        await Effect.runPromise(issues.inspect(580, { includeCodeFromIssues: [] }))
      ).toMatchObject({ blockersReady: true, prerequisite: { base: current, prBase: 'main' } });
      git('remote', 'remove', 'origin');
      await expect(
        Effect.runPromise(issues.inspect(580, { includeCodeFromIssues: [] }))
      ).rejects.toMatchObject({ _tag: 'Unavailable' });
    } finally {
      await host.cleanup();
    }
  }
);

it(
  'invalidates an explicit inclusion of divergent verified code instead of waiting for it',
  drivenAdapterIntegrationTests,
  async () => {
    const host = await protocol();
    const git = (...args: string[]) =>
      execFileSync('git', ['-C', host.repository, ...args], { encoding: 'utf8' }).trim();
    const commit = (message: string) =>
      git(
        '-c',
        'user.name=Test',
        '-c',
        'user.email=test@example.invalid',
        'commit',
        '--allow-empty',
        '-m',
        message
      );
    try {
      git('remote', 'add', 'origin', host.repository);
      git('switch', '-c', 'first');
      commit('first verified code');
      const first = git('rev-parse', 'HEAD');
      git('switch', '-c', 'second', host.base);
      commit('second verified code');
      const second = git('rev-parse', 'HEAD');
      await host.save({ prerequisiteHeads: { 591: first, 592: second } });
      const issues = githubIssues({
        project: host.repository,
        base: host.base,
        prerequisites: [
          { issue: 573, pr: 591, commit: first },
          { issue: 574, pr: 592, commit: second },
        ],
        read: host.readGitHub,
      });
      const includeCodeFromIssues = [573, 574];
      expect(await Effect.runPromise(issues.inspect(580, { includeCodeFromIssues }))).toMatchObject(
        {
          blockersReady: false,
          blockedReason: 'No verified prerequisite publication contains all required code',
        }
      );
      expect(
        await Effect.runPromise(issues.inspect(580, { includeCodeFromIssues }))
      ).not.toHaveProperty('comparisonInvalid');
      expect(
        await Effect.runPromise(issues.inspect(580, { includeCodeFromIssues, explicit: true }))
      ).toMatchObject({ blockersReady: false, comparisonInvalid: true });
    } finally {
      await host.cleanup();
    }
  }
);

it(
  'uses one verified inclusion even when it is not an explicit blocker, and rejects unavailable code',
  drivenAdapterIntegrationTests,
  async () => {
    const host = await protocol();
    const git = (...args: string[]) =>
      execFileSync('git', ['-C', host.repository, ...args], { encoding: 'utf8' }).trim();
    try {
      git('remote', 'add', 'origin', host.repository);
      git('switch', '-c', 'included');
      git(
        '-c',
        'user.name=Test',
        '-c',
        'user.email=test@example.invalid',
        'commit',
        '--allow-empty',
        '-m',
        'verified inclusion'
      );
      const included = git('rev-parse', 'HEAD');
      await host.save({ prerequisiteHeads: { 591: included } });
      const configuration = {
        project: host.repository,
        base: 'f'.repeat(40),
        prerequisites: [{ issue: 573, pr: 591, commit: included }],
        read: host.readGitHub,
      };
      const issues = githubIssues(configuration);
      expect(
        await Effect.runPromise(issues.inspect(580, { includeCodeFromIssues: [573] }))
      ).toMatchObject({
        blockersReady: true,
        selectionBase: host.base,
        prerequisite: { base: included, prBase: 'factory/pr-591' },
      });
      expect(
        await Effect.runPromise(issues.inspect(580, { includeCodeFromIssues: [574] }))
      ).toMatchObject({ blockersReady: false });
      const ambiguous = githubIssues({
        ...configuration,
        prerequisites: [...configuration.prerequisites, { issue: 573, pr: 592, commit: included }],
      });
      expect(
        await Effect.runPromise(ambiguous.inspect(580, { includeCodeFromIssues: [573] }))
      ).toMatchObject({ blockersReady: false });
    } finally {
      await host.cleanup();
    }
  }
);

it(
  'fetches verified included code that is not yet present in the execution repository',
  drivenAdapterIntegrationTests,
  async () => {
    const host = await protocol();
    const consumer = join(host.directory, 'consumer');
    const git = (...args: string[]) =>
      execFileSync('git', ['-C', host.repository, ...args], { encoding: 'utf8' }).trim();
    try {
      execFileSync('git', ['clone', '--no-local', host.repository, consumer]);
      git('switch', '-c', 'remote-inclusion');
      git(
        '-c',
        'user.name=Test',
        '-c',
        'user.email=test@example.invalid',
        'commit',
        '--allow-empty',
        '-m',
        'remote-only verified code'
      );
      const included = git('rev-parse', 'HEAD');
      expect(() =>
        execFileSync('git', ['-C', consumer, 'cat-file', '-e', included], { stdio: 'pipe' })
      ).toThrow();
      await host.save({ prerequisiteHeads: { 591: included } });
      const issues = githubIssues({
        project: consumer,
        base: host.base,
        prerequisites: [{ issue: 573, pr: 591, commit: included }],
        read: host.readGitHub,
      });
      expect(
        await Effect.runPromise(issues.inspect(580, { includeCodeFromIssues: [573] }))
      ).toMatchObject({
        blockersReady: true,
        prerequisite: { base: included, prBase: 'factory/pr-591' },
      });
    } finally {
      await host.cleanup();
    }
  }
);

it.each(['factory/pr-591', 'release/2.0+hotfix'])(
  'uses prior passing CI for the exact clean rebase while new checks are pending on %s',
  drivenAdapterIntegrationTests,
  async (branch) => {
    const host = await protocol();
    const git = (...args: string[]) =>
      execFileSync('git', ['-C', host.repository, ...args], { encoding: 'utf8' }).trim();
    try {
      git('remote', 'add', 'origin', host.repository);
      const commit = (name: string) => {
        git(
          '-c',
          'user.name=Test',
          '-c',
          'user.email=test@example.invalid',
          'commit',
          '--allow-empty',
          '-m',
          name
        );
        return git('rev-parse', 'HEAD');
      };
      git('switch', '-c', branch);
      const previousHead = commit('accepted prerequisite');
      git('reset', '--keep', host.base);
      const head = commit('cleanly replayed prerequisite');
      const url = 'https://github.com/rafaeltab/wallpaperdb/pull/591';
      await host.save({ prerequisiteHeads: { 591: previousHead } });

      const names = ['Build, Lint, and Test', 'E2E Tests', 'Container E2E Tests'];
      let ignored: readonly string[] = [];
      let failure = false;
      let passed = false;
      let target = 'main';
      const clean = {
        pr: 591,
        url,
        head,
        branch,
        previousHead,
        previousTarget: 'old-base',
        target: 'main',
        onto: host.base,
        previousChecks: names.map((name) => ({ name, state: 'passed' as const })),
      };
      const configuration = {
        project: host.repository,
        base: host.base,
        prerequisites: [{ issue: 573, pr: 591, commit: previousHead }],
        ignoredCiChecks: Effect.sync(() => ignored),
        managedRebases: Effect.succeed([clean]),
        read: (args: string[]) =>
          args[0] === 'pr' &&
          args[1] === 'view' &&
          args[2] === '591' &&
          args.at(-1)?.includes('statusCheckRollup')
            ? Promise.resolve({
                url,
                state: 'OPEN',
                headRefOid: head,
                headRefName: clean.branch,
                baseRefName: target,
                baseRefOid: host.base,
                mergeable: 'MERGEABLE',
                statusCheckRollup: [
                  ...(passed
                    ? names.map((name) => ({ name, status: 'COMPLETED', conclusion: 'SUCCESS' }))
                    : [{ name: 'Build, Lint, and Test', status: 'IN_PROGRESS', conclusion: null }]),
                  ...(failure
                    ? [{ name: 'Advisory check', status: 'COMPLETED', conclusion: 'FAILURE' }]
                    : []),
                ],
              })
            : host.readGitHub(args),
      };
      const candidate = { includeCodeFromIssues: [573], explicit: true };
      const read = (config = configuration) =>
        Effect.runPromise(githubIssues(config).inspect(580, candidate));
      expect(await read()).toMatchObject({
        blockersReady: true,
        prerequisite: { base: head, prBase: clean.branch, pullRequest: 591 },
      });
      expect(await read({ ...configuration, managedRebases: Effect.succeed([]) })).toMatchObject({
        blockersReady: false,
      });
      expect(
        await read({
          ...configuration,
          managedRebases: Effect.succeed([{ ...clean, previousChecks: [] }]),
        })
      ).toMatchObject({ blockersReady: false });

      const simple = { ...clean, classification: 'simple' as const };
      expect(
        await read({ ...configuration, managedRebases: Effect.succeed([simple]) })
      ).toMatchObject({ blockersReady: true, prerequisite: { base: head } });

      const complex = { ...simple, classification: 'complex' as const };
      const afterComplex = { ...configuration, managedRebases: Effect.succeed([complex]) };
      expect(await read(afterComplex)).toMatchObject({ blockersReady: false });

      // A clean rebase after a complex resolution must not revive evidence
      // from before the resolution.
      const intervening = commit('complex resolution before another replay');
      const complexBeforeReplay = { ...complex, head: intervening };
      const replay = { ...clean, previousHead: intervening, previousTarget: 'main' };
      expect(
        await read({
          ...configuration,
          managedRebases: Effect.succeed([complexBeforeReplay, { ...replay, previousChecks: [] }]),
        })
      ).toMatchObject({ blockersReady: false });
      expect(
        await read({
          ...configuration,
          managedRebases: Effect.succeed([complexBeforeReplay, replay]),
        })
      ).toMatchObject({ blockersReady: true, prerequisite: { base: head } });
      passed = true;
      expect(await read(afterComplex)).toMatchObject({
        blockersReady: true,
        prerequisite: { base: head },
      });
      passed = false;

      // The issue records only the oldest commit in this two-rebase lineage.
      const intermediateAssertion = { issue: 573, pr: 591, commit: intervening };
      const twoRebases = {
        ...configuration,
        managedRebases: Effect.succeed([{ ...simple, head: intervening }, replay]),
        prerequisites: [intermediateAssertion],
      };
      expect(await read(twoRebases)).toMatchObject({
        blockersReady: true,
        prerequisite: { base: head },
      });
      const unrecordedReview = { ...intermediateAssertion, reviewedCommit: head };
      expect(await read({ ...twoRebases, prerequisites: [unrecordedReview] })).toMatchObject({
        blockersReady: false,
      });

      failure = true;
      expect(await read()).toMatchObject({ blockersReady: false });
      ignored = ['Advisory check'];
      expect(await read()).toMatchObject({ blockersReady: true, prerequisite: { base: head } });
      target = 'unexpected-target';
      expect(await read()).toMatchObject({ blockersReady: false });
    } finally {
      await host.cleanup();
    }
  }
);
