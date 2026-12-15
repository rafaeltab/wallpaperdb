import { controlledPlanningSafetyLayer } from '@wallpaperdb/factory-test-fixtures';
import { execFileSync } from 'node:child_process';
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
import { protocol, sendTo } from '@wallpaperdb/factory-test-fixtures';
// classification/uncertain: service-composition/integration — every test here: capability exercised with real git, stores and fake CLI processes; capability permits only unit, so is service-composition right or should this be driven-adapter/integration?
import { serviceCompositionTests } from '@wallpaperdb/factory-test-fixtures';

async function fixture() {
  const host = await protocol();
  const previous = { path: process.env.PATH, fixture: process.env.FACTORY_FIXTURE };
  process.env.PATH = `${host.directory}:${previous.path}`;
  process.env.FACTORY_FIXTURE = host.configFile;
  const git = (...args: string[]) =>
    execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const origin = join(host.directory, 'origin.git');
  git('init', '--bare', origin);
  git('-C', host.repository, 'remote', 'add', 'origin', origin);
  git('-C', host.repository, 'push', 'origin', 'HEAD:refs/heads/main');
  git('--git-dir', origin, 'symbolic-ref', 'HEAD', 'refs/heads/main');
  const publisher = join(host.directory, 'publisher');
  git('clone', origin, publisher);
  await writeFile(join(publisher, 'landed-A.txt'), 'required landed A');
  git('-C', publisher, 'add', '.');
  git(
    '-C',
    publisher,
    '-c',
    'user.name=Test',
    '-c',
    'user.email=test@example.invalid',
    'commit',
    '-m',
    'landed A'
  );
  const landed = git('-C', publisher, 'rev-parse', 'HEAD');
  git('-C', publisher, 'push', 'origin', 'main');
  const observation = {
    lost: false,
    blockers: [{ number: 573, state: 'closed' }],
    issueStates: { 573: 'CLOSED' },
    defaultBranch: { name: 'main', tip: landed },
    landedPrerequisites: { 573: [591] },
    mergedPrerequisites: {
      591: {
        merged: true,
        merge_commit_sha: landed,
        head: { sha: 'a'.repeat(40) },
        base: { ref: 'main', repo: { full_name: 'rafaeltab/wallpaperdb' } },
        html_url: 'https://github.com/rafaeltab/wallpaperdb/pull/591',
      },
    },
  };
  await host.save(observation);
  return {
    host,
    git,
    landed,
    publisher,
    origin,
    observation,
    close: async () => {
      process.env.PATH = previous.path;
      if (previous.fixture === undefined) delete process.env.FACTORY_FIXTURE;
      else process.env.FACTORY_FIXTURE = previous.fixture;
      await host.cleanup();
    },
  };
}

it(
  'launches a new dependent with remotely landed code after the configured base becomes stale',
  serviceCompositionTests,
  async () => {
    const f = await fixture();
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
    const f = await fixture();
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
    const f = await fixture();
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
    const f = await fixture();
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
    const f = await fixture();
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
    const f = await fixture();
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
    const f = await fixture();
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
    const f = await fixture();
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
    const f = await fixture();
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

async function advanceDefault(f: Awaited<ReturnType<typeof fixture>>, changedProof: object = {}) {
  await writeFile(join(f.publisher, 'unrelated-default.txt'), 'unrelated default advance');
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
    'unrelated A2'
  );
  const tip = f.git('-C', f.publisher, 'rev-parse', 'HEAD');
  f.git('-C', f.publisher, 'push', 'origin', 'main');
  await f.host.save({ ...f.observation, defaultBranch: { name: 'main', tip }, ...changedProof });
  return tip;
}
/** Issue #575 also blocks the work, and landed on main at this tip. */
const anotherLanding = ({ observation }: Awaited<ReturnType<typeof fixture>>, tip: string) => ({
  defaultBranch: { name: 'main', tip },
  blockers: [{ number: 575, state: 'closed' }, ...observation.blockers],
  issueStates: { ...observation.issueStates, 575: 'CLOSED' },
  landedPrerequisites: { ...observation.landedPrerequisites, 575: [592] },
  mergedPrerequisites: {
    ...observation.mergedPrerequisites,
    592: {
      ...observation.mergedPrerequisites[591],
      merge_commit_sha: tip,
      html_url: 'https://github.com/rafaeltab/wallpaperdb/pull/592',
    },
  },
});

async function reservedRuntime(
  f: Awaited<ReturnType<typeof fixture>>,
  afterReservation?: () => Promise<void>
) {
  const issues = githubIssues({
    send: sendTo(f.host.github.github),
    project: f.host.repository,
    base: f.host.base,
  });
  const persisted = fileScheduleStore(join(f.host.directory, 'reserved-schedule'));
  let observedReservation = false;
  const store: ScheduleStore = {
    withCycle: persisted.withCycle,
    read: () => persisted.read(),
    save: (state) =>
      Effect.gen(function* () {
        const saved = yield* persisted.save(state);
        if (saved && state.admissions.length && !observedReservation) {
          observedReservation = true;
          if (afterReservation) yield* Effect.promise(afterReservation);
        }
        return saved;
      }),
  };
  const worker = ManagedRuntime.make(
    JobLive.pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.succeed(JobStore, fileStore(join(f.host.directory, 'reserved-job'))),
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
  const job = await worker.runPromise(Job);
  const runtime = ManagedRuntime.make(
    SchedulerLive.pipe(
      Layer.provide(controlledPlanningSafetyLayer),
      Layer.provide(Layer.succeed(Time, { now: () => Effect.succeed(0) })),
      Layer.provide(
        Layer.mergeAll(
          Layer.succeed(Issues, issues),
          Layer.succeed(JobPool, { job: () => Effect.succeed(job) }),
          Layer.succeed(ScheduleStore, store),
          Layer.succeed(Plan, {
            verification: () => Effect.succeed(null),
            preview: () => Effect.die('Reserved slot must reconcile before planning'),
          }),
          Layer.succeed(PlanningSource, {
            verify: () => Effect.succeed(undefined),
            read: () => Effect.die('Reserved slot must reconcile before discovery'),
          })
        )
      )
    )
  );
  return {
    scheduler: await runtime.runPromise(Scheduler),
    run: <A>(
      effect: Effect.Effect<A, import('@wallpaperdb/factory-capabilities/job').Unavailable>
    ) => runtime.runPromise(effect),
    store: persisted,
    issues,
    job,
    close: async () => {
      await runtime.dispose();
      await worker.dispose();
    },
  };
}

it(
  'starts the reserved comparison when default advances between reservation and job inspection',
  serviceCompositionTests,
  async () => {
    const f = await fixture();
    const r = await reservedRuntime(f, async () => {
      await advanceDefault(f);
    });
    try {
      const result = await r.run(
        r.scheduler.start({ issue: 574, base: f.host.base, context: 'Only B' })
      );
      expect(result.kind).toBe('job');
      if (result.kind !== 'job' || result.execution.kind !== 'found')
        throw new Error('Missing bound job');
      expect(result.intent).toMatchObject({ base: f.landed, prBase: 'main', context: 'Only B' });
      expect(await readFile(join(result.execution.worktree, 'landed-A.txt'), 'utf8')).toBe(
        'required landed A'
      );
      await r.run(r.scheduler.tick(f.host.base));
      expect((await Effect.runPromise(r.store.read())).admissions).toHaveLength(1);
      expect(
        (await f.host.calls()).filter(
          (call) => call.args[1] === 'start' && call.args.includes('--worktree')
        )
      ).toHaveLength(1);
    } finally {
      await r.close();
      await f.close();
    }
  }
);

it.each([false, true])(
  'recovers a durable pre-launch reservation after a safe advance, lost launch response %s',
  serviceCompositionTests,
  async (lost) => {
    const f = await fixture();
    let r = await reservedRuntime(f);
    try {
      const proof = await Effect.runPromise(r.issues.inspect(574));
      expect(proof.prerequisite?.base).toBe(f.landed);
      const reserved = {
        issue: 574,
        base: f.landed,
        prBase: 'main',
        prerequisiteEvidence: 'Original admitted A evidence',
        context: 'Retain exact context',
      };
      const state = await Effect.runPromise(r.store.read());
      expect(
        await Effect.runPromise(
          r.store.save({ ...state, revision: state.revision + 1, admissions: [reserved] })
        )
      ).toBe(true);
      expect(await Effect.runPromise(r.job.status())).toEqual({ kind: 'empty' });
      await r.close();
      const tip = await advanceDefault(f);
      await f.host.save({ ...f.observation, defaultBranch: { name: 'main', tip }, lost });
      r = await reservedRuntime(f);
      const first = await r.run(r.scheduler.tick(f.host.base));
      expect(first.jobs[0]?.kind).toBe('job');
      const job = first.jobs[0];
      if (job?.kind !== 'job' || job.execution.kind !== 'found')
        throw new Error('Missing recovered worker');
      expect(job.intent).toMatchObject({
        issue: 574,
        base: f.landed,
        prBase: 'main',
        context: reserved.context,
      });
      expect(await readFile(join(job.execution.worktree, 'landed-A.txt'), 'utf8')).toBe(
        'required landed A'
      );
      const next = await r.run(r.scheduler.tick(f.host.base));
      expect(next.state.admissions).toEqual([reserved]);
      expect(next.jobs[0]).toMatchObject({
        kind: 'job',
        intent: { id: job.intent.id, base: f.landed },
      });
      expect(
        (await f.host.calls()).filter(
          (call) => call.args[1] === 'start' && call.args.includes('--worktree')
        )
      ).toHaveLength(1);
    } finally {
      await r.close();
      await f.close();
    }
  }
);

it.each([
  'required-code',
  'target',
  'operator-pin',
  'divergent',
  'missing-object',
  'malformed',
] as const)(
  'does not certify an invalid reserved comparison: %s',
  serviceCompositionTests,
  async (kind) => {
    const f = await fixture();
    try {
      const initial = githubIssues({
        send: sendTo(f.host.github.github),
        project: f.host.repository,
        base: f.host.base,
      });
      await Effect.runPromise(initial.inspect(574));
      const tip = await advanceDefault(f);
      let candidate = f.landed;
      if (kind === 'divergent') {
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
          'divergent candidate'
        );
        candidate = f.git('-C', f.host.repository, 'rev-parse', 'HEAD');
      }
      if (kind === 'required-code')
        await f.host.save({
          ...f.observation,
          ...anotherLanding(f, tip),
        });
      if (kind === 'missing-object') candidate = 'f'.repeat(40);
      if (kind === 'malformed') candidate = 'not-a-commit';
      const issues = githubIssues({
        send: sendTo(f.host.github.github),
        project: f.host.repository,
        base: kind === 'operator-pin' ? tip : f.host.base,
      });
      const result = issues.inspect(574, {
        base: candidate,
        prBase: kind === 'target' ? 'other-target' : 'main',
      });
      if (kind === 'missing-object')
        await expect(Effect.runPromise(result)).rejects.toMatchObject({ _tag: 'Unavailable' });
      else expect(await Effect.runPromise(result)).toMatchObject({ blockersReady: false });
    } finally {
      await f.close();
    }
  }
);

it(
  'revalidates current open-prerequisite CI and head evidence for candidate proofs',
  serviceCompositionTests,
  async () => {
    const f = await fixture();
    try {
      // Bring the accepted open prerequisite's Git objects into the owning repository.
      f.git(
        '-C',
        f.host.repository,
        'fetch',
        '--no-tags',
        '--no-write-fetch-head',
        'origin',
        f.landed
      );
      const issues = githubIssues({
        send: sendTo(f.host.github.github),
        project: f.host.repository,
        base: f.host.base,
        readyPrerequisites: () => Effect.succeed([{ issue: 573, pr: 591, commit: f.landed }]),
      });
      for (const state of ['SUCCESS', 'FAILURE', 'changed-head']) {
        await f.host.save({
          ...f.observation,
          issueStates: { 573: 'OPEN' },
          prerequisiteHeads: { 591: state === 'changed-head' ? f.host.base : f.landed },
          prerequisiteCI: state === 'FAILURE' ? 'FAILURE' : 'SUCCESS',
        });
        const result = await Effect.runPromise(
          issues.inspect(574, { base: f.landed, prBase: 'factory/pr-591' })
        );
        expect(result.blockersReady).toBe(state === 'SUCCESS');
      }
    } finally {
      await f.close();
    }
  }
);

it(
  'invalidates an explicit comparison when an omitted mandatory blocker is open',
  serviceCompositionTests,
  async () => {
    const f = await fixture();
    try {
      const issues = githubIssues({
        send: sendTo(f.host.github.github),
        project: f.host.repository,
        base: f.host.base,
      });
      const selection = {
        includeCodeFromIssues: [],
        explicit: true,
        base: f.landed,
        prBase: 'main',
      };
      expect(await Effect.runPromise(issues.inspect(574, selection))).toMatchObject({
        blockersReady: true,
      });

      await f.host.save({ ...f.observation, issueStates: { 573: 'OPEN' } });
      expect(await Effect.runPromise(issues.inspect(574, selection))).toMatchObject({
        blockersReady: false,
        comparisonInvalid: true,
        blockedReason: 'Mandatory prerequisite omitted from inclusion list',
      });
    } finally {
      await f.close();
    }
  }
);

it.each([
  {
    reason: 'its verified landing is outside the pin',
    verified: true,
    invalid: { comparisonInvalid: true },
  },
  { reason: 'its delivery is unverified', verified: false, invalid: {} },
])(
  'blocks an omitted closed prerequisite when $reason',
  serviceCompositionTests,
  async ({ verified, invalid }) => {
    const f = await fixture();
    try {
      if (!verified) await f.host.save({ ...f.observation, landedPrerequisites: {} });
      const issues = githubIssues({
        send: sendTo(f.host.github.github),
        project: f.host.repository,
        base: f.host.base,
      });
      const result = await Effect.runPromise(
        issues.inspect(574, {
          includeCodeFromIssues: [],
          explicit: true,
          selectionBase: f.host.base,
          base: f.landed,
          prBase: 'main',
        })
      );
      expect(result).toStrictEqual({
        open: true,
        author: 'rafaeltab',
        labels: ['ready-for-agent'],
        projectStatus: 'Planned',
        url: 'https://github.com/rafaeltab/wallpaperdb/issues/574',
        title: 'Controlled issue',
        blockers: [573],
        blockersReady: false,
        blockedReason: 'Mandatory prerequisite omitted from inclusion list',
        selectionBase: f.host.base,
        ...invalid,
      });
    } finally {
      await f.close();
    }
  }
);

it(
  'keeps a pre-launch reservation without dispatch when its current required code has changed',
  serviceCompositionTests,
  async () => {
    const f = await fixture();
    const r = await reservedRuntime(f);
    try {
      await Effect.runPromise(r.issues.inspect(574));
      const reserved = { issue: 574, base: f.landed, prBase: 'main', context: 'Only B' };
      const state = await Effect.runPromise(r.store.read());
      expect(
        await Effect.runPromise(
          r.store.save({ ...state, revision: state.revision + 1, admissions: [reserved] })
        )
      ).toBe(true);
      const tip = await advanceDefault(f);
      await f.host.save({
        ...f.observation,
        ...anotherLanding(f, tip),
      });
      for (let observation = 0; observation < 2; observation++) {
        const pending = await r.run(r.scheduler.tick(f.host.base));
        expect(pending.jobs).toEqual([{ kind: 'empty' }]);
        expect(pending.state.admissions).toEqual([reserved]);
      }
      expect(
        await Effect.runPromise(fileStore(join(f.host.directory, 'reserved-job')).read())
      ).toBeNull();
      expect(
        (await f.host.calls()).filter(
          (call) => call.args[1] === 'start' && call.args.includes('--worktree')
        )
      ).toHaveLength(0);
    } finally {
      await r.close();
      await f.close();
    }
  }
);

it(
  'distinguishes fresh tip selection from proof of an existing containing comparison',
  serviceCompositionTests,
  async () => {
    const f = await fixture();
    try {
      const issues = githubIssues({
        send: sendTo(f.host.github.github),
        project: f.host.repository,
        base: f.host.base,
      });
      expect(await Effect.runPromise(issues.inspect(574))).toMatchObject({
        prerequisite: { base: f.landed, prBase: 'main' },
      });
      const tip = await advanceDefault(f);
      expect(await Effect.runPromise(issues.inspect(574))).toMatchObject({
        prerequisite: { base: tip, prBase: 'main' },
      });
      expect(await Effect.runPromise(issues.inspect(574, { base: f.landed }))).toMatchObject({
        blockersReady: true,
        prerequisite: { base: f.landed, prBase: 'main' },
      });
      expect(f.git('-C', f.host.repository, 'rev-parse', 'HEAD')).toBe(f.host.base);
    } finally {
      await f.close();
    }
  }
);
