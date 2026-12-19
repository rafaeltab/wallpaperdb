import { controlledPlanningSafetyLayer } from '@wallpaperdb/factory-test-fixtures';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Effect, Layer, ManagedRuntime } from 'effect';
import { expect, it } from 'vitest';
import {
  Job,
  JobLive,
  JobStore,
  Issues,
  Execution,
  Time,
} from '@wallpaperdb/factory-capabilities/job';
import {
  Scheduler,
  SchedulerLive,
  Plan,
  PlanningSource,
  ScheduleStore,
  JobPool,
} from '@wallpaperdb/factory-capabilities/plan';
import { githubIssues, mainTip } from '@wallpaperdb/factory-adapter-github';
import { t3Execution } from '@wallpaperdb/factory-adapter-t3';
import { fileStore, fileScheduleStore } from '@wallpaperdb/factory-adapter-store';
import { sendTo } from '@wallpaperdb/factory-test-fixtures';
// classification/uncertain: service-composition/integration — every test here: capability exercised with real git, stores and fake CLI processes; capability permits only unit, so is service-composition right or should this be driven-adapter/integration?
import { serviceCompositionTests } from '@wallpaperdb/factory-test-fixtures';
import { landedFixture } from './fixtures/landed-prerequisites.js';

it(
  'launches a new dependent with remotely landed code after the configured base becomes stale',
  serviceCompositionTests,
  async () => {
    const f = await landedFixture();
    const issues = githubIssues({
      send: sendTo(f.host.github.github),
      project: f.host.repository,
      base: f.host.base,
    });
    const worker = ManagedRuntime.make(
      JobLive.pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.succeed(JobStore, fileStore(join(f.host.directory, 'job'))),
            Layer.succeed(Issues, issues),
            Layer.succeed(Time, { now: () => Effect.succeed(1) }),
            Layer.succeed(
              Execution,
              t3Execution({
                readMainTip: mainTip(sendTo(f.host.github.github)),
                ...f.host.mcp,
                project: f.host.repository,
                projectId: 'project-id',
                binary: f.host.binary,
              })
            )
          )
        )
      )
    );
    let runtime: ManagedRuntime.ManagedRuntime<Scheduler, never> | undefined;
    try {
      expect(() =>
        f.git('-C', f.host.repository, 'cat-file', '-e', `${f.landed}^{commit}`)
      ).toThrow();
      await writeFile(join(f.host.repository, '.git', 'FETCH_HEAD'), 'operator fetch marker\n');
      const job = await worker.runPromise(Job);
      expect(
        await worker.runPromise(
          job.start({
            actionId: 'stale-main',
            issue: 574,
            base: f.host.base,
            selectionBase: f.host.base,
            prBase: 'main',
            includeCodeFromIssues: [],
            context: 'Only B',
          })
        )
      ).toEqual({ kind: 'rejected' });
      expect(await worker.runPromise(job.status())).toEqual({ kind: 'empty' });
      runtime = ManagedRuntime.make(
        SchedulerLive.pipe(
          Layer.provide(controlledPlanningSafetyLayer),
          Layer.provide(Layer.succeed(Time, { now: () => Effect.succeed(0) })),
          Layer.provide(
            Layer.mergeAll(
              Layer.succeed(Issues, issues),
              Layer.succeed(JobPool, { job: () => Effect.succeed(job) }),
              Layer.succeed(ScheduleStore, fileScheduleStore(join(f.host.directory, 'schedule'))),
              Layer.succeed(Plan, {
                verification: () => Effect.succeed(null),
                preview: () => Effect.die('Manual admission does not plan'),
              }),
              Layer.succeed(PlanningSource, {
                verify: () => Effect.succeed(undefined),
                read: () => Effect.die('Manual admission does not discover'),
              })
            )
          )
        )
      );
      const scheduler = await runtime.runPromise(Scheduler);
      const started = await runtime.runPromise(
        scheduler.start({ issue: 574, base: f.host.base, context: 'Only B' })
      );
      if (started.kind !== 'job' || started.execution.kind !== 'found')
        throw new Error(JSON.stringify(started));
      expect(await readFile(join(started.execution.worktree, 'landed-A.txt'), 'utf8')).toBe(
        'required landed A'
      );
      expect(started.intent).toMatchObject({ base: f.landed, prBase: 'main', context: 'Only B' });
      expect(await readFile(join(f.host.repository, '.git', 'FETCH_HEAD'), 'utf8')).toBe(
        'operator fetch marker\n'
      );
      expect(f.git('-C', f.host.repository, 'rev-parse', 'refs/remotes/origin/main')).toBe(
        f.host.base
      );
      expect(f.git('-C', f.host.repository, 'rev-parse', 'HEAD')).toBe(f.host.base);
      expect(f.git('-C', started.execution.worktree, 'rev-parse', 'HEAD')).toBe(f.landed);
      expect(
        f.git('-C', f.host.repository, 'rev-list', '--merges', `${f.host.base}..${f.landed}`)
      ).toBe('');
    } finally {
      await runtime?.dispose();
      await worker.dispose();
      await f.close();
    }
  }
);

it.each(['unmerged', 'feature-target', 'ambiguous'] as const)(
  'does not turn an unverifiable closed blocker into readiness: %s',
  serviceCompositionTests,
  async (kind) => {
    const f = await landedFixture();
    try {
      const pr = f.observation.mergedPrerequisites[591];
      const changed = {
        ...pr,
        ...(kind === 'unmerged' ? { merged: false } : {}),
        ...(kind === 'feature-target' ? { base: { ...pr.base, ref: 'feature' } } : {}),
      };
      await f.host.save({
        ...f.observation,
        landedPrerequisites: { 573: kind === 'ambiguous' ? [591, 592] : [591] },
        mergedPrerequisites: {
          591: changed,
          592: {
            ...pr,
            merge_commit_sha: 'b'.repeat(40),
            html_url: 'https://github.com/rafaeltab/wallpaperdb/pull/592',
          },
        },
      });
      const issues = githubIssues({
        send: sendTo(f.host.github.github),
        project: f.host.repository,
        base: f.host.base,
      });
      expect(await Effect.runPromise(issues.inspect(574))).toMatchObject({ blockersReady: false });
    } finally {
      await f.close();
    }
  }
);

it(
  'keeps arbitrary closure blocked and missing landing observations visibly unavailable',
  serviceCompositionTests,
  async () => {
    const f = await landedFixture();
    try {
      const issues = githubIssues({
        send: sendTo(f.host.github.github),
        project: f.host.repository,
        base: f.host.base,
      });
      f.host.github.failNextRequest({ kind: 'unavailable' }, { operation: 'readPullRequestMerge' });
      await expect(Effect.runPromise(issues.inspect(574))).rejects.toMatchObject({
        _tag: 'Unavailable',
      });
      await f.host.save({ ...f.observation, landedPrerequisites: {} });
      expect(await Effect.runPromise(issues.inspect(574))).toMatchObject({ blockersReady: false });
    } finally {
      await f.close();
    }
  }
);

it(
  'refuses to replace a divergent operator pin with the new default tip',
  serviceCompositionTests,
  async () => {
    const f = await landedFixture();
    try {
      await writeFile(join(f.host.repository, 'operator.txt'), 'Keep operator code');
      f.git('-C', f.host.repository, 'add', '.');
      f.git(
        '-C',
        f.host.repository,
        '-c',
        'user.name=Test',
        '-c',
        'user.email=test@example.invalid',
        'commit',
        '-m',
        'operator pin'
      );
      const pin = f.git('-C', f.host.repository, 'rev-parse', 'HEAD');
      const issues = githubIssues({
        send: sendTo(f.host.github.github),
        project: f.host.repository,
        base: pin,
      });
      expect(await Effect.runPromise(issues.inspect(574))).toMatchObject({ blockersReady: false });
      expect(f.git('-C', f.host.repository, 'rev-parse', 'HEAD')).toBe(pin);
      expect(await readFile(join(f.host.repository, 'operator.txt'), 'utf8')).toBe(
        'Keep operator code'
      );
    } finally {
      await f.close();
    }
  }
);

it(
  'rejects a merge result that is not an ancestor of the authenticated default tip',
  serviceCompositionTests,
  async () => {
    const f = await landedFixture();
    try {
      f.git(
        '-C',
        f.host.repository,
        '-c',
        'user.name=Test',
        '-c',
        'user.email=test@example.invalid',
        'commit',
        '--allow-empty',
        '-m',
        'not landed'
      );
      const unrelated = f.git('-C', f.host.repository, 'rev-parse', 'HEAD');
      await f.host.save({
        ...f.observation,
        mergedPrerequisites: {
          591: { ...f.observation.mergedPrerequisites[591], merge_commit_sha: unrelated },
        },
      });
      const issues = githubIssues({
        send: sendTo(f.host.github.github),
        project: f.host.repository,
        base: f.host.base,
      });
      expect(await Effect.runPromise(issues.inspect(574))).toMatchObject({ blockersReady: false });
    } finally {
      await f.close();
    }
  }
);

it.each([true, false])(
  'requires mixed open and landed prerequisites to coexist in a selected tip: %s',
  serviceCompositionTests,
  async (containsA) => {
    const f = await landedFixture();
    try {
      f.git('-C', f.publisher, 'checkout', '-b', 'B', containsA ? f.landed : f.host.base);
      await writeFile(join(f.publisher, 'B.txt'), 'open B');
      f.git('-C', f.publisher, 'add', '.');
      f.git(
        '-C',
        f.publisher,
        '-c',
        'user.name=Test',
        '-c',
        'user.email=test@example.invalid',
        'commit',
        '-m',
        'B'
      );
      const b = f.git('-C', f.publisher, 'rev-parse', 'HEAD');
      f.git('-C', f.publisher, 'push', 'origin', 'B');
      f.git('-C', f.host.repository, 'fetch', '--no-tags', '--no-write-fetch-head', 'origin', b);
      // Unrelated main advancement does not invalidate B's inclusion of landed A.
      f.git('-C', f.publisher, 'checkout', 'main');
      f.git(
        '-C',
        f.publisher,
        '-c',
        'user.name=Test',
        '-c',
        'user.email=test@example.invalid',
        'commit',
        '--allow-empty',
        '-m',
        'main advances'
      );
      const tip = f.git('-C', f.publisher, 'rev-parse', 'HEAD');
      f.git('-C', f.publisher, 'push', 'origin', 'main');
      await f.host.save({
        ...f.observation,
        defaultBranch: { name: 'main', tip },
        blockers: [
          { number: 573, state: 'closed' },
          { number: 574, state: 'open' },
        ],
        prerequisiteHeads: { 592: b },
      });
      const issues = githubIssues({
        send: sendTo(f.host.github.github),
        project: f.host.repository,
        base: f.host.base,
        readyPrerequisites: () => Effect.succeed([{ issue: 574, pr: 592, commit: b }]),
      });
      const result = await Effect.runPromise(issues.inspect(575));
      expect(result.blockersReady).toBe(containsA);
      if (containsA)
        expect(result).toMatchObject({ prerequisite: { base: b, prBase: 'factory/pr-592' } });
      await f.host.save({
        ...f.observation,
        defaultBranch: { name: 'main', tip },
        blockers: [
          { number: 573, state: 'closed' },
          { number: 574, state: 'open' },
        ],
        prerequisiteHeads: { 592: b },
        prerequisiteCI: 'FAILURE',
      });
      expect(await Effect.runPromise(issues.inspect(575))).toMatchObject({ blockersReady: false });
    } finally {
      await f.close();
    }
  }
);

it(
  'reports missing Git objects as unavailable when the authenticated tip cannot be fetched',
  serviceCompositionTests,
  async () => {
    const f = await landedFixture();
    try {
      f.git('-C', f.host.repository, 'remote', 'remove', 'origin');
      const issues = githubIssues({
        send: sendTo(f.host.github.github),
        project: f.host.repository,
        base: f.host.base,
      });
      await expect(Effect.runPromise(issues.inspect(574))).rejects.toMatchObject({
        _tag: 'Unavailable',
      });
      expect(f.git('-C', f.host.repository, 'rev-parse', 'HEAD')).toBe(f.host.base);
    } finally {
      await f.close();
    }
  }
);

it(
  'binds a valid operator pin already containing landed code instead of reverting to a caller base',
  serviceCompositionTests,
  async () => {
    const f = await landedFixture();
    try {
      f.git(
        '-C',
        f.host.repository,
        'fetch',
        '--no-tags',
        '--no-write-fetch-head',
        'origin',
        f.landed
      );
      f.git('-C', f.host.repository, 'checkout', '--detach', f.landed);
      f.git(
        '-C',
        f.host.repository,
        '-c',
        'user.name=Test',
        '-c',
        'user.email=test@example.invalid',
        'commit',
        '--allow-empty',
        '-m',
        'operator pin including A'
      );
      const pin = f.git('-C', f.host.repository, 'rev-parse', 'HEAD');
      const issues = githubIssues({
        send: sendTo(f.host.github.github),
        project: f.host.repository,
        base: pin,
        prBase: 'operator/base',
      });
      expect(await Effect.runPromise(issues.inspect(574))).toMatchObject({
        blockersReady: true,
        prerequisite: { base: pin, prBase: 'operator/base' },
      });
      expect(f.git('-C', f.host.repository, 'rev-parse', 'HEAD')).toBe(pin);
    } finally {
      await f.close();
    }
  }
);

it(
  'uses the default-branch merge result after rebasing changed the original PR commit IDs',
  serviceCompositionTests,
  async () => {
    const f = await landedFixture();
    try {
      await f.host.save({
        ...f.observation,
        mergedPrerequisites: {
          591: { ...f.observation.mergedPrerequisites[591], head: { sha: 'f'.repeat(40) } },
        },
      });
      const issues = githubIssues({
        send: sendTo(f.host.github.github),
        project: f.host.repository,
        base: f.host.base,
      });
      expect(await Effect.runPromise(issues.inspect(574))).toMatchObject({
        blockersReady: true,
        prerequisite: { base: f.landed, prBase: 'main' },
      });
    } finally {
      await f.close();
    }
  }
);
