import { controlledPlanningSafetyLayer } from './fixtures/planning-safety.js';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  Scheduler,
  SchedulerLive,
  ScheduleStore,
  JobPool,
  Plan,
  PlanningSource,
  type ProposedAction,
} from '../src/capabilities/plan/index.js';
import { controlledScheduleStore } from './fixtures/schedule-store.js';
import type { Status } from '../src/capabilities/job/index.js';
import { chmod, mkdir } from 'node:fs/promises';
import { readFile, writeFile, readdir, rename, unlink } from './fixtures/durable-state.js';
import { join } from 'node:path';
import { Effect, Layer, ManagedRuntime } from 'effect';
import {
  AgentReconciliationPolicy,
  Job,
  JobLive,
  JobStore,
  Issues,
  Execution,
  Time,
  ContinuationAdmission,
} from '../src/capabilities/job/index.js';
import { fileScheduleStore, fileStore } from '../src/adapters/store/index.js';
import { t3Execution } from '../src/adapters/t3/index.js';
import { expect, it, vi } from 'vitest';
import { githubIssues, githubRebaseHosting, githubRequests } from '../src/adapters/github/index.js';
import { gitRebaseSource } from '../src/adapters/git/index.js';
import {
  managedRebase,
  type PublishedRebase,
  type RebaseProgress,
} from '../src/capabilities/rebase/index.js';
import { startFactory } from '../src/composition/index.js';
import { reuseGitAncestry } from './fixtures/git-ancestry.js';
import { joinFixture } from './fixtures/join.js';
import { inProcessT3Reads } from './fixtures/in-process-t3.js';
import { reuseLooseRemoteHeads } from './fixtures/loose-remote-heads.js';
// classification/uncertain: service-composition/integration — every test here: capability exercised with real git, stores and fake CLI processes; capability permits only unit, so is service-composition right or should this be driven-adapter/integration?
import { serviceCompositionTests } from './helpers/tags.js';

const fixture = (options: Parameters<typeof joinFixture>[0] = {}) =>
  joinFixture({ inProcess: true, persistentT3Reads: true, ...options });

async function saveLanding(
  f: Pick<Awaited<ReturnType<typeof fixture>>, 'host' | 'git'>,
  patch: object
) {
  const next = { ...JSON.parse(await readFile(f.host.configFile, 'utf8')), ...patch };
  if (next.landing) {
    const merges = {
      101: { merge: next.landing.merge, head: next.landing.head },
      ...next.landing.merges,
    };
    next.landing = { ...next.landing, pr: 101 };
    next.defaultBranch = { name: 'main', tip: f.git('rev-parse', 'main') };
    next.issueStates = { ...next.issueStates };
    next.landedPrerequisites = { ...next.landedPrerequisites };
    next.mergedPrerequisites = { ...next.mergedPrerequisites };
    for (const [key, value] of Object.entries(merges)) {
      const fact = JSON.parse(JSON.stringify(value));
      const number = Number(key);
      const issue = number - 100;
      next.issueStates[issue] = next.landing.issueState ?? 'CLOSED';
      next.landedPrerequisites[issue] = [number];
      next.mergedPrerequisites[key] = {
        merged: true,
        head: { sha: fact.head },
        merge_commit_sha: fact.merge,
        html_url: `https://github.com/rafaeltab/wallpaperdb/pull/${key}`,
        base: { ref: 'main', repo: { full_name: 'rafaeltab/wallpaperdb' } },
      };
    }
  }
  await f.host.save(next);
}
async function landedFixture(
  options: Parameters<typeof fixture>[0] & {
    retain?: boolean;
    legacyBoundaryWarning?: boolean;
    survivors?: readonly number[];
    manualRecovery?: number;
  } = {}
) {
  const f = await fixture({ ...options, looseHeadReads: true });
  const { host, git } = f;
  const initial = JSON.parse(await readFile(host.configFile, 'utf8'));
  const a = git('rev-parse', 'A');
  const b = git('rev-parse', 'B');
  git('switch', 'main');
  await writeFile(join(host.repository, 'unrelated.txt'), 'default advance');
  git('add', '.');
  git('commit', '-m', 'unrelated');
  git('cherry-pick', a);
  const merged = git('rev-parse', 'HEAD');
  git('push', 'origin', 'main');
  git('switch', '--detach', host.base);
  const joinState = {
    ...initial.join,
    prs: { ...initial.join.prs, 101: { branch: 'A', base: 'main', state: 'MERGED' } },
  };
  await saveLanding(f, {
    join: joinState,
    landing: { merge: merged, head: a },
    restack: options.restack ? { review: true, ...options.restack } : undefined,
    joinWriter: options.writer,
  });
  const config = {
    project: host.repository,
    base: host.base,
    prerequisites: [
      { issue: 1, pr: 101, commit: a, parent: host.base },
      { issue: 2, pr: 102, commit: b, parent: a },
      { issue: 3, pr: 103, commit: f.d, parent: b },
      { issue: 4, pr: 104, commit: f.c, parent: a },
    ],
    joins: {
      directory: join(host.directory, 'joins'),
      binary: host.binary,
      projectId: 'project-id',
      ...f.host.mcp,
    },
  };
  if (options.retain !== false) {
    // Restore the durable seed accepted before the cutover. Reconciliation may
    // finish this operation with the same parents and landed code.
    const survivors = options.survivors ?? [2, 3, 4];
    const numbers = [-101, ...survivors];
    const key = createHash('sha256').update(JSON.stringify(numbers)).digest('hex');
    const directory = join(config.joins.directory, key);
    const layers = config.prerequisites.map((item) => ({
      ...item,
      branch: joinState.prs[item.pr].branch,
      prBase: joinState.prs[item.pr].base,
      url: `https://github.com/rafaeltab/wallpaperdb/pull/${item.pr}`,
      ...(options.legacyBoundaryWarning && {
        liveHead: item.commit,
        state: item.pr === 101 ? 'MERGED' : 'OPEN',
        targetChanged: false,
        parentPinned: true,
        divergent: false,
      }),
    }));
    const seed = layers.filter(({ issue }) => survivors.includes(issue));
    const proof = {
      issue: 1,
      pr: 101,
      url: layers[0].url,
      commit: merged,
      originalHead: a,
      branch: 'main',
      tip: merged,
    };
    if (options.legacyBoundaryWarning) {
      // The old writer claimed these branches before checking the boundary.
      // It could verify the merge while the closed issue still lacked its closing PR reference.
      await saveLegacyClaims(
        config.joins.directory,
        key,
        seed.map(({ branch }) => branch)
      );
      await writeFile(join(directory, 'boundary-problem.json'), JSON.stringify(seed));
      // On retry the closing reference is available, but the writer stops after saving the seed.
    }
    for (const [file, value] of Object.entries({
      'boundary.json': { base: merged, prBase: 'main', pin: host.base, landed: [proof] },
      'landing.json': {
        anchor: layers[0],
        commit: merged,
        branch: 'main',
        covered: [a],
        removed: [101],
      },
      'seed.json': seed,
      ...(!options.legacyBoundaryWarning && { 'request.json': { numbers } }),
      ...(options.manualRecovery !== undefined && {
        'blocked.json': { kind: 'manual-recovery', issue: options.manualRecovery },
        'recovery-progress.json': {
          issue: options.manualRecovery,
          active: false,
          progress: 'Closed-unmerged or externally divergent work requires manual recovery',
        },
      }),
    }))
      await writeFile(join(directory, file), JSON.stringify(value));
  }
  return {
    ...f,
    a,
    b,
    merged,
    config,
    issues: githubIssues(config, f.readGitHub),
    joinState,
    initial,
  };
}
it(
  'defers retained maintenance on the destination of a composed managed checkpoint',
  serviceCompositionTests,
  async () => {
    const f = await landedFixture({ lose: 'base' });
    const branchHead = (branch: string) =>
      f.git('ls-remote', '--heads', 'origin', `refs/heads/${branch}`).split(/\s/)[0];
    const state = f.host.directory;
    const schedule = fileScheduleStore(state);
    const start = () =>
      startFactory({
        ...f.host.mcpEnvironment,
        FACTORY_PROJECT: f.host.repository,
        FACTORY_T3_PROJECT_ID: 'project-id',
        FACTORY_BASE: f.host.base,
        FACTORY_T3_BINARY: f.host.binary,
        FACTORY_STATE: state,
        FACTORY_PREREQUISITES: JSON.stringify(f.config.prerequisites),
        FACTORY_PORT: '0',
      });
    let running: Awaited<ReturnType<typeof startFactory>> | undefined;
    try {
      if (!f.issues.reconcile) throw new Error('Missing reconciliation');
      await expect(Effect.runPromise(f.issues.reconcile())).rejects.toMatchObject({
        operation: 'reconcile-prerequisite-joins',
      });
      const partiallyPublishedB = branchHead('B');
      const livePath = join(state, 'join-live.json');
      const retained = JSON.parse(await readFile(livePath, 'utf8'));
      const head = f.git('commit-tree', `${f.c}^{tree}`, '-p', f.c, '-m', 'Replayed E');
      f.git('push', 'origin', `${head}:refs/heads/E`);
      const action: ProposedAction = {
        kind: 'rebase',
        id: 'existing-pr',
        reason: 'Finish publishing E on C',
        dependsOn: [],
        topic: { kind: 'pr', pr: 105, head: f.host.base },
        destination: { kind: 'pr', pr: 104, head: f.c },
      };
      const comparison = {
        expectedHead: f.host.base,
        boundary: f.host.base,
        onto: f.c,
        branch: 'E',
        target: 'C',
        previousTarget: 'main',
        checks: [],
      };
      const prs = {
        ...retained.prs,
        105: { branch: 'E', base: 'main', head: f.host.base },
      };
      await writeFile(livePath, JSON.stringify({ ...retained, prs }));
      expect(
        await Effect.runPromise(
          schedule.save({
            revision: 0,
            concurrency: 1,
            allowance: 1,
            paused: false,
            admissions: [],
            actions: [
              { state: 'running', action, progress: { phase: 'replayed', comparison, head } },
            ],
          })
        )
      ).toBe(true);

      await saveLanding(f, { planning: { candidates: [], issues: [] } });
      const callsBeforeStartup = (await f.host.calls()).length;
      running = await start();
      await vi.waitFor(
        async () => {
          expect(
            (await f.host.calls())
              .slice(callsBeforeStartup)
              .some(
                ({ args }) =>
                  args[0] === 'pr' &&
                  args[1] === 'view' &&
                  args[2] === '105' &&
                  args[args.indexOf('--json') + 1]?.split(',').includes('baseRefOid')
              )
          ).toBe(true);
        },
        { timeout: 15000, interval: 30 }
      );
      // Hold both operations at the observed branch comparison.
      await running.start(1);
      expect((await running.schedule()).state.actions?.[0]?.state).toBe('running');
      expect(['B', 'C', 'D'].map(branchHead)).toEqual([partiallyPublishedB, f.c, f.d]);
      await running.close();

      await writeFile(
        livePath,
        JSON.stringify({
          ...retained,
          prs: { ...prs, 105: { branch: 'E', base: 'main' } },
        })
      );
      running = await start();
      await vi.waitFor(
        async () => {
          expect((await running?.schedule())?.state.actions?.[0]).toMatchObject({
            state: 'published',
            result: { pr: 105, head, rebase: { target: 'C', onto: f.c } },
          });
          expect(branchHead('C')).not.toBe(f.c);
        },
        { timeout: 15000, interval: 30 }
      );
      expect(f.git('log', '--format=%s', `${f.merged}..${branchHead('C')}`)).toBe('C\nD\nB');
    } finally {
      await running?.close();
      await f.close();
    }
  }
);

it(
  'leaves ordinary survivors in place after a partial merge until an explicit rebase',
  serviceCompositionTests,
  async () => {
    const f = await landedFixture({ retain: false });
    const { host, git, merged } = f;
    const { issues } = f;
    const head = (branch: string) =>
      git('ls-remote', '--heads', 'origin', `refs/heads/${branch}`).split(/\s/)[0];
    const before = [f.b, f.d, f.c];
    try {
      await saveLanding(f, {
        join: { ...f.joinState, members: [], groups: [] },
      });
      await Effect.runPromise(required(issues.reconcile)());
      expect(['B', 'D', 'C'].map(head)).toEqual(before);
      const hosting = githubRebaseHosting(
        githubRequests({
          project: host.repository,
          directory: host.directory,
          signal: AbortSignal.timeout(10_000),
        })
      );
      const targets = () =>
        Effect.runPromise(Effect.forEach([102, 103, 104], (pr) => hosting.observe(pr))).then(
          (comparisons) => comparisons.map(({ target }) => target)
        );
      expect(await targets()).toEqual(['A', 'B', 'A']);

      const rebase = managedRebase(hosting, gitRebaseSource(host.repository));
      const request = {
        actionId: 'rebase-b-after-a-landed',
        topic: { pr: 102, head: f.b },
        destination: { kind: 'branch' as const, branch: 'main' },
      };
      let progress: RebaseProgress | undefined;
      let published: PublishedRebase | undefined;
      for (let step = 0; step < 4; step++) {
        const result = await Effect.runPromise(rebase.advance(request, progress));
        if (result.kind === 'published') {
          published = result.result;
          break;
        }
        if (result.kind !== 'checkpoint') throw new Error(JSON.stringify(result));
        progress = result.progress;
      }
      const result = required(published);
      expect(result).toMatchObject({ pr: 102, onto: merged, target: 'main' });
      expect(['B', 'D', 'C'].map(head)).toEqual([result.head, f.d, f.c]);
      expect(git('log', '--format=%s', `${merged}..${result.head}`)).toBe('B');
      expect(await targets()).toEqual(['main', 'B', 'A']);
      console.log(
        `Ordinary partial merge: survivors retained ${before.join(', ')}. Explicit rebase published B as ${result.head} onto ${merged}.`
      );
    } finally {
      await f.close();
    }
  }
);

async function saveLegacyClaims(root: string, key: string, branches: readonly string[]) {
  for (const branch of branches) {
    const resource = createHash('sha256').update(`branch:${branch}`).digest('hex');
    await writeFile(join(root, 'writers', resource, 'writer-0.json'), JSON.stringify({ key }));
  }
}

it.each([
  'an interrupted provider read',
  'a recorded boundary problem',
  'the boundary write',
  'the landing write',
] as const)(
  'releases legacy maintenance claims left by %s before replay preparation',
  serviceCompositionTests,
  async (interruption) => {
    const hasBoundary =
      interruption === 'the boundary write' || interruption === 'the landing write';
    const f = await landedFixture({ retain: hasBoundary });
    const root = f.config.joins.directory;
    const key = createHash('sha256')
      .update(JSON.stringify([-101, 2, 3, 4]))
      .digest('hex');
    const survivors = f.config.prerequisites.slice(1).map((item) => ({
      ...item,
      branch: f.joinState.prs[item.pr].branch,
      prBase: f.joinState.prs[item.pr].base,
      url: `https://github.com/rafaeltab/wallpaperdb/pull/${item.pr}`,
    }));
    try {
      // The old maintenance writer claimed branches before reading the boundary.
      await saveLegacyClaims(
        root,
        key,
        survivors.map(({ branch }) => branch)
      );
      if (interruption === 'a recorded boundary problem')
        await writeFile(join(root, key, 'boundary-problem.json'), JSON.stringify(survivors));
      if (hasBoundary) {
        const journal = join(root, key);
        await unlink(join(journal, 'request.json'));
        await unlink(join(journal, 'seed.json'));
        if (interruption === 'the boundary write') await unlink(join(journal, 'landing.json'));
      }

      const reopened = githubIssues(f.config, f.readGitHub);
      await Effect.runPromise(required(reopened.reconcile)());
      expect(await Effect.runPromise(required(reopened.retainedPublicationPending)(['B']))).toBe(
        false
      );
      expect(await Effect.runPromise(required(reopened.recoveries)())).toEqual([]);
      for (const { branch, commit } of survivors)
        expect(f.git('ls-remote', '--heads', 'origin', `refs/heads/${branch}`).split(/\s/)[0]).toBe(
          commit
        );
    } finally {
      await f.close();
    }
  }
);

it.each(['request only', 'request and ordinary join boundary'] as const)(
  'keeps a legacy writer claim guarded after saving the %s',
  serviceCompositionTests,
  async (prefix) => {
    const f = await landedFixture({ retain: false });
    const root = f.config.joins.directory;
    const numbers = [2, 4];
    const key = createHash('sha256').update(JSON.stringify(numbers)).digest('hex');
    try {
      await saveLegacyClaims(root, key, ['B', 'C']);
      await writeFile(join(root, key, 'request.json'), JSON.stringify({ numbers }));
      if (prefix === 'request and ordinary join boundary') {
        const base = f.host.base;
        await writeFile(
          join(root, key, 'boundary.json'),
          JSON.stringify({ base, prBase: 'main', pin: base, landed: [] })
        );
      }
      const pending = required(f.issues.retainedPublicationPending);
      expect(await Effect.runPromise(pending(['B']))).toBe(true);
      expect(await Effect.runPromise(pending(['unrelated']))).toBe(false);
    } finally {
      await f.close();
    }
  }
);

it(
  'retains the original-head legacy boundary warning until replay verification finishes',
  serviceCompositionTests,
  async () => {
    const f = await landedFixture({ legacyBoundaryWarning: true });
    const root = f.config.joins.directory;
    const numbers = [-101, 2, 3, 4];
    const key = createHash('sha256').update(JSON.stringify(numbers)).digest('hex');
    const warningPath = join(root, key, 'boundary-problem.json');
    try {
      const savedWarning = await readFile(warningPath, 'utf8');
      const pending = required(f.issues.retainedPublicationPending);
      const recoveries = async () => {
        const rows = await Effect.runPromise(required(f.issues.recoveries)());
        return [...rows].sort((left, right) => left.issue - right.issue);
      };
      const reconcile = () => Effect.runPromise(required(f.issues.reconcile)());
      const intent = {
        id: 'C',
        issue: 4,
        issueUrl: 'https://github.com/rafaeltab/wallpaperdb/issues/4',
        branch: 'C',
        base: f.a,
        prBase: 'A',
        context: '',
        createdAt: 0,
        expectedStage: 'implementation' as const,
      };
      const observe = () => Effect.runPromise(f.issues.pullRequest(intent));
      const warnings = [2, 3, 4].map((issue) => ({
        issue,
        pr: `https://github.com/rafaeltab/wallpaperdb/pull/${100 + issue}`,
        active: false,
        phase: 'manual-recovery',
        progress:
          'No verified containing boundary retains the operator pin and current landed facts; manual recovery required',
      }));
      expect(await Effect.runPromise(pending(['B', 'main']))).toBe(true);
      expect(await recoveries()).toEqual(warnings);
      expect(await observe()).toMatchObject({
        kind: 'found',
        commit: f.c,
        base: 'A',
        ready: false,
        manualRecovery: true,
        lifecycle: 'Verified containing boundary unavailable',
      });

      await saveLanding(f, { pendingChecks: { 102: 'rewritten' } });
      await reconcile();
      const head = f.git('ls-remote', '--heads', 'origin', 'refs/heads/C').split(/\s/)[0];
      expect(head).not.toBe(f.c);
      expect(f.git('log', '--format=%s', `${f.merged}..${head}`)).toBe('C\nD\nB');
      expect(await recoveries()).toEqual(warnings);
      expect(await observe()).toMatchObject({
        kind: 'found',
        commit: head,
        base: 'D',
        ready: false,
        maintenancePending: true,
        manualRecovery: false,
      });

      await saveLanding(f, { pendingChecks: {} });
      await reconcile();
      expect(await recoveries()).toEqual([]);
      expect(await readFile(warningPath, 'utf8')).toBe(savedWarning);
      expect(await observe()).toMatchObject({
        kind: 'found',
        commit: head,
        base: 'D',
        ready: true,
        reviewedCommit: f.c,
      });
      expect(await Effect.runPromise(pending(['B', 'C', 'D']))).toBe(false);
    } finally {
      await f.close();
    }
  }
);

it.each(['closed', 'divergent'] as const)(
  'preserves a %s descendant and reports manual recovery after landing',
  serviceCompositionTests,
  async (kind) => {
    const f = await landedFixture({ manualRecovery: 4 });
    try {
      if (kind === 'closed') Object.assign(f.joinState.prs[104], { state: 'CLOSED' });
      else f.git('push', '--force', 'origin', `${f.d}:refs/heads/C`);
      await saveLanding(f, { join: f.joinState, landing: { merge: f.merged, head: f.a } });
      if (!f.issues.reconcile || !f.issues.recoveries) throw new Error('Missing reconciliation');
      await Effect.runPromise(f.issues.reconcile());
      expect(f.git('ls-remote', '--heads', 'origin', 'refs/heads/B').split(/\s/)[0]).toBe(f.b);
      expect(f.git('ls-remote', '--heads', 'origin', 'refs/heads/C').split(/\s/)[0]).toBe(
        kind === 'closed' ? f.c : f.d
      );
      expect(await Effect.runPromise(f.issues.recoveries())).toContainEqual(
        expect.objectContaining({
          issue: 4,
          active: false,
          progress: expect.stringContaining('manual recovery'),
        })
      );
    } finally {
      await f.close();
    }
  }
);
it.each(['CI', 'writer'] as const)(
  'keeps landing maintenance incomplete while %s is pending',
  serviceCompositionTests,
  async (kind) => {
    const f = await landedFixture(kind === 'CI' ? { ciFails: true } : { writer: true });
    try {
      if (!f.issues.reconcile) throw new Error('Missing reconciliation');
      await Effect.runPromise(f.issues.reconcile());
      const intent = {
        id: 'B',
        issue: 2,
        issueUrl: 'https://github.com/rafaeltab/wallpaperdb/issues/2',
        branch: 'B',
        base: f.a,
        prBase: 'A',
        context: '',
        createdAt: 0,
        expectedStage: 'implementation' as const,
      };
      expect(await Effect.runPromise(f.issues.pullRequest(intent))).not.toMatchObject({
        reviewedCommit: f.b,
        ready: true,
      });
      if (kind === 'writer')
        expect(f.git('ls-remote', '--heads', 'origin', 'refs/heads/B').split(/\s/)[0]).toBe(f.b);
    } finally {
      await f.close();
    }
  }
);
it.each(['SIMPLE', 'COMPLEX'] as const)(
  'maintains landed stacks through %s conflict recovery and current CI',
  serviceCompositionTests,
  async (outcome) => {
    const f = await landedFixture({ conflict: true, restack: { outcome, review: true } });
    try {
      if (!f.issues.reconcile) throw new Error('Missing reconciliation');
      await Effect.runPromise(f.issues.reconcile());
      await Effect.runPromise(f.issues.reconcile());
      expect(await Effect.runPromise(f.issues.recoveries?.() ?? Effect.succeed([]))).toContainEqual(
        expect.objectContaining({
          classification: outcome,
          active: false,
          progress: 'Verified; downstream readiness may proceed',
        })
      );
      const head = f.git('ls-remote', '--heads', 'origin', 'refs/heads/C').split(/\s/)[0];
      expect(f.git('rev-list', '--merges', `${f.merged}..${head}`)).toBe('');
      expect(f.git('log', '--format=%s', `${f.merged}..${head}`)).toBe('C\nD\nB');
    } finally {
      await f.close();
    }
  }
);

it(
  'reserves the released recovery slot before a COMPLEX review send alongside unrelated work',
  serviceCompositionTests,
  async () => {
    const f = await fixture({
      conflict: true,
      restack: { outcome: 'COMPLEX', review: true, question: 'Wait' },
    });
    const store = controlledScheduleStore();
    let unrelated: Status = { kind: 'empty' };
    const pool: JobPool = {
      job: () =>
        Effect.succeed({
          retry: () => Effect.die('Unexpected fresh retry in this fixture'),
          readPublication: () => Effect.succeed(undefined),
          status: () => Effect.succeed(unrelated),
          start: (command) =>
            Effect.sync(() => {
              unrelated = {
                kind: 'job',
                intent: {
                  ...command,
                  id: 'unrelated',
                  issueUrl: 'https://github.com/rafaeltab/wallpaperdb/issues/99',
                  branch: 'unrelated',
                  createdAt: 0,
                  expectedStage: 'implementation',
                },
                elapsedMs: 0,
                execution: { kind: 'absent' },
              };
              return unrelated;
            }),
          resume: () => Effect.succeed({ kind: 'rejected' as const }),
          cancel: () => Effect.succeed({ kind: 'rejected' as const }),
        }),
    };
    const issues: Issues = {
      ...f.issues,
      inspect: (number) =>
        number === 99
          ? Effect.succeed({
              open: true,
              author: 'rafaeltab',
              labels: ['ready-for-agent'],
              url: 'https://github.com/rafaeltab/wallpaperdb/issues/99',
              blockers: [],
              blockersReady: true,
            })
          : f.issues.inspect(number),
    };
    const input = () => ({
      issues: [],
      job: { kind: 'empty' as const },
      scheduleRevision: Effect.runSync(store.read()).revision,
      admissions: [],
      paused: false,
      capacity: { concurrency: 1, admission: -1 },
    });
    const runtime = ManagedRuntime.make(
      SchedulerLive.pipe(
        Layer.provide(controlledPlanningSafetyLayer),
        Layer.provide(Layer.succeed(Time, { now: () => Effect.succeed(0) })),
        Layer.provide(
          Layer.mergeAll(
            Layer.succeed(ScheduleStore, store),
            Layer.succeed(JobPool, pool),
            Layer.succeed(Issues, issues),
            Layer.succeed(Plan, {
              verification: () => Effect.succeed(null),
              preview: () =>
                Effect.succeed({ kind: 'stale', selected: [], rejected: [], input: input() }),
            }),
            Layer.succeed(PlanningSource, {
              verify: () => Effect.succeed(undefined),
              read: () =>
                Effect.sync(() => {
                  expect(unrelated.kind === 'job' && unrelated.delivery?.ready).toBe(true);
                  return input();
                }),
            })
          )
        )
      )
    );
    try {
      await Effect.runPromise(
        store.save({ revision: 0, concurrency: 1, allowance: -1, paused: false, admissions: [] })
      );
      await Effect.runPromise(f.issues.prepare?.(5) ?? Effect.void);
      await Effect.runPromise(f.issues.reconcile?.() ?? Effect.void);
      expect(await Effect.runPromise(f.issues.recoveries?.() ?? Effect.succeed([]))).toEqual([
        expect.objectContaining({ active: false }),
      ]);
      const scheduler = await runtime.runPromise(Scheduler);
      expect(
        (await runtime.runPromise(scheduler.start({ issue: 99, base: f.host.base, context: '' })))
          .kind
      ).toBe('job');
      const path = join(f.host.directory, 'restacker.json');
      const saved = JSON.parse(await readFile(path, 'utf8'));
      saved.thread.status = 'completed';
      saved.thread.pendingRequestCount = 0;
      saved.messages = [
        { role: 'user', text: `Factory instruction ${saved.operation}:resolve.` },
        { role: 'assistant', text: '<RESTACK>COMPLEX</RESTACK>' },
        {
          role: 'assistant',
          runId: 'resolve-run',
          text: JSON.stringify({
            version: 1,
            kind: 'state',
            jobId: saved.operation,
            implemented: saved.implemented,
            base: saved.onto,
            checked: saved.head,
            checks: { format: true, lint: true, tests: true, coverage: true, crap: true },
          }),
        },
      ];
      await writeFile(path, JSON.stringify(saved));
      await runtime.runPromise(scheduler.tick(f.host.base));
      expect(
        (await f.host.calls()).filter((call) => ['send', 't3_thread_send'].includes(call.args[1]))
      ).toHaveLength(0);
      const root = join(f.host.directory, 'joins');
      const operation = (await readdir(root)).find((name) => /^[a-f0-9]{64}$/.test(name));
      if (!operation) throw new Error('Missing operation');
      const claims = await readdir(join(root, operation, 'recovery'));
      const reviewClaim = join(root, operation, 'recovery', claims[0], 'review-delivery.json');
      await expect(readFile(reviewClaim)).rejects.toMatchObject({ code: 'ENOENT' });
      expect((await runtime.runPromise(scheduler.status())).recoveries).toEqual([
        expect.objectContaining({ active: false }),
      ]);
      const current = await Effect.runPromise(
        pool.job(99).pipe(Effect.flatMap((job) => job.status()))
      );
      if (current.kind !== 'job') throw new Error('Missing admitted job');
      unrelated = {
        ...current,
        delivery: { stage: 'publication', commit: f.host.base, ready: true, landed: false },
      };
      await runtime.runPromise(scheduler.tick(f.host.base));
      expect(
        (await f.host.calls()).filter((call) => ['send', 't3_thread_send'].includes(call.args[1]))
      ).toHaveLength(1);
      expect(JSON.parse(await readFile(reviewClaim, 'utf8')).commit).toBe(saved.head);
      expect(
        JSON.parse(await readFile(join(f.host.directory, 'review-capacity-observed.json'), 'utf8'))
      ).toContainEqual(
        expect.objectContaining({
          issue: 4,
          active: true,
          progress: 'Independent review capacity reserved',
        })
      );
    } finally {
      await runtime.dispose();
      await f.close();
    }
  }
);

it(
  'retargets the final PR to default with its pinned boundary and dissolves its native stack',
  serviceCompositionTests,
  async () => {
    const f = await landedFixture({ cCommits: 2, survivors: [4] });
    try {
      f.joinState.prs[104].base = 'main';
      f.joinState.members = [101, 104].map(
        (number) => `https://github.com/rafaeltab/wallpaperdb/pull/${number}`
      );
      await saveLanding(f, { join: f.joinState, landing: { merge: f.merged, head: f.a } });
      const issues = githubIssues(
        {
          ...f.config,
          prerequisites: f.config.prerequisites.filter((item) => [1, 4].includes(item.issue)),
        },
        f.readGitHub
      );
      if (!issues.reconcile) throw new Error('Missing reconciliation');
      await Effect.runPromise(issues.reconcile());
      const head = f.git('ls-remote', '--heads', 'origin', 'refs/heads/C').split(/\s/)[0];
      expect(f.git('log', '--format=%s', `${f.merged}..${head}`)).toBe('C2\nC');
      const state = JSON.parse(await readFile(join(f.host.directory, 'join-live.json'), 'utf8'));
      expect(state.prs[104].base).toBe('main');
      expect(state.members).toEqual([]);
    } finally {
      await f.close();
    }
  }
);
it(
  'keeps missing closing-link automation pending after retargeting to default',
  serviceCompositionTests,
  async () => {
    const f = await landedFixture();
    try {
      await saveLanding(f, {
        join: f.joinState,
        landing: { merge: f.merged, head: f.a },
        missingClosingLink: true,
      });
      if (!f.issues.reconcile || !f.issues.recoveries) throw new Error('Missing reconciliation');
      await Effect.runPromise(f.issues.reconcile());
      expect(await Effect.runPromise(f.issues.recoveries())).toContainEqual(
        expect.objectContaining({
          issue: 2,
          active: false,
          progress: expect.stringContaining('linked closing issue'),
        })
      );
      expect(
        await readdir(join(f.host.directory, 'joins')).then(async (keys) =>
          Promise.all(
            keys
              .filter((key) => /^[a-f0-9]{64}$/.test(key))
              .map((key) => readdir(join(f.host.directory, 'joins', key)))
          )
        )
      ).not.toContainEqual(expect.arrayContaining(['complete.json']));
    } finally {
      await f.close();
    }
  }
);
it.each([false, true])(
  'reconciles a lost retarget response with pending CI %s',
  serviceCompositionTests,
  async (pendingCI) => {
    const f = await landedFixture({ lose: 'base' });
    try {
      if (!f.issues.reconcile) throw new Error('Missing reconciliation');
      await expect(Effect.runPromise(f.issues.reconcile())).rejects.toMatchObject({
        operation: 'reconcile-prerequisite-joins',
      });
      const reopened = githubIssues(f.config, f.readGitHub);
      if (!reopened.reconcile || !reopened.retainedPublicationPending)
        throw new Error('Missing retained publication service');
      const overlap = reopened.retainedPublicationPending(['B', 'new-target']);
      expect(await Effect.runPromise(overlap)).toBe(true);
      expect(await Effect.runPromise(reopened.retainedPublicationPending(['independent']))).toBe(
        false
      );

      const livePath = join(f.host.directory, 'join-live.json');
      const interrupted = JSON.parse(await readFile(livePath, 'utf8'));
      if (pendingCI)
        await writeFile(livePath, JSON.stringify({ ...interrupted, newCI: 'IN_PROGRESS' }));
      await Effect.runPromise(reopened.reconcile());
      if (!pendingCI) expect(await Effect.runPromise(overlap)).toBe(false);
      const head = f.git('ls-remote', '--heads', 'origin', 'refs/heads/C').split(/\s/)[0];
      expect(f.git('log', '--format=%s', `${f.merged}..${head}`)).toBe('C\nD\nB');
      const live = JSON.parse(await readFile(join(f.host.directory, 'join-live.json'), 'utf8'));
      expect(live.prs[102].base).toBe('main');
      expect(live.members).toEqual(
        pendingCI
          ? interrupted.members
          : [102, 103, 104].map(
              (number) => `https://github.com/rafaeltab/wallpaperdb/pull/${number}`
            )
      );
      if (pendingCI) {
        await writeFile(
          livePath,
          JSON.stringify({
            ...live,
            prs: { ...live.prs, 102: { ...live.prs[102], base: 'A' } },
          })
        );
        const afterManagedRetarget = githubIssues(f.config, f.readGitHub);
        if (!afterManagedRetarget.retainedPublicationPending || !afterManagedRetarget.reconcile)
          throw new Error('Missing retained publication service');
        expect(
          await Effect.runPromise(afterManagedRetarget.retainedPublicationPending(['B', 'C']))
        ).toBe(false);
        await Effect.runPromise(afterManagedRetarget.reconcile());
        const updated = JSON.parse(await readFile(livePath, 'utf8'));
        expect(updated.prs[102].base).toBe('A');
      }
    } finally {
      await f.close();
    }
  }
);
it.each(['lost reply', 'unconfirmed edit'] as const)(
  'reconciles retained publication after %s',
  serviceCompositionTests,
  async (scenario) => {
    const f = await landedFixture();
    const read = f.readGitHub;
    const remoteHead = (branch: string) =>
      f.git('ls-remote', '--heads', 'origin', `refs/heads/${branch}`).split(/\s/)[0];
    const livePath = join(f.host.directory, 'join-live.json');
    let interruptEdit = true;
    try {
      if (!read) throw new Error('Missing GitHub transport');
      const interruptPr = scenario === 'unconfirmed edit' ? '102' : '104';
      const issues = githubIssues(f.config, async (args, signal) => {
        if (interruptEdit && args[0] === 'pr' && args[1] === 'edit' && args[2] === interruptPr) {
          if (scenario === 'unconfirmed edit') return null;
          await read(args, signal);
          throw new Error('Lost final retarget response');
        }
        return read(args, signal);
      });
      if (!issues.reconcile || !issues.retainedPublicationPending)
        throw new Error('Missing retained publication service');
      const overlap = issues.retainedPublicationPending(['C']);
      if (scenario === 'unconfirmed edit') {
        await saveLanding(f, { join: { ...f.joinState, newCI: 'IN_PROGRESS' } });
        await Effect.runPromise(issues.reconcile());
        expect(remoteHead('B')).not.toBe(f.b);
        expect(remoteHead('C')).toBe(f.c);
        expect(await Effect.runPromise(overlap)).toBe(true);
        interruptEdit = false;
        await Effect.runPromise(issues.reconcile());
        expect(await Effect.runPromise(overlap)).toBe(false);
        return;
      }

      await expect(Effect.runPromise(issues.reconcile())).rejects.toMatchObject({
        operation: 'reconcile-prerequisite-joins',
      });
      const settled = JSON.parse(await readFile(livePath, 'utf8'));
      expect(settled.prs[104].base).toBe('D');
      const headB = remoteHead('B');
      const headC = remoteHead('C');
      f.git('switch', 'main');
      f.git('merge', '--ff-only', headB);
      const mergedB = f.git('rev-parse', 'HEAD');
      f.git('push', 'origin', 'main');
      f.git('push', 'origin', '--delete', 'B');
      f.git('switch', '--detach', f.host.base);
      const prs = {
        ...settled.prs,
        102: { ...settled.prs[102], state: 'MERGED', head: headB },
        103: { ...settled.prs[103], base: 'main' },
      };
      await saveLanding(f, {
        landing: { merge: f.merged, head: f.a, merges: { 102: { merge: mergedB, head: headB } } },
      });
      await writeFile(livePath, JSON.stringify({ ...settled, prs, newCI: 'IN_PROGRESS' }));
      const reopened = githubIssues(f.config, read);
      if (!reopened.reconcile || !reopened.retainedPublicationPending)
        throw new Error('Missing retained publication service');
      expect(await Effect.runPromise(reopened.retainedPublicationPending(['C']))).toBe(false);
      await Effect.runPromise(reopened.reconcile());
      expect(remoteHead('C')).toBe(headC);
      const current = JSON.parse(await readFile(livePath, 'utf8'));
      expect(current.prs[103].base).toBe('main');
    } finally {
      await f.close();
    }
  }
);

it(
  'keeps retained maintenance on the latest published target after repeated retargets',
  serviceCompositionTests,
  async () => {
    const f = await fixture();
    try {
      const onto = f.git('rev-parse', 'A');
      f.git('branch', 'alternate', onto);
      f.git('branch', 'third-base', onto);
      f.git('push', 'origin', 'alternate', 'third-base');
      const config = JSON.parse(await readFile(f.host.configFile, 'utf8'));
      await f.host.save({
        ...config,
        join: {
          ...config.join,
          prs: { ...config.join.prs, 104: { branch: 'C', base: 'alternate' } },
        },
      });
      const directory = join(f.host.directory, 'joins');
      const history = [
        ['A', 'alternate'],
        ['alternate', 'third-base'],
        ['third-base', 'alternate'],
      ].map(([previousTarget, target]) => ({
        pr: 104,
        url: 'https://github.com/rafaeltab/wallpaperdb/pull/104',
        branch: 'C',
        previousHead: f.c,
        head: f.c,
        previousTarget,
        target,
        onto,
        previousChecks: [],
      }));
      const issues = githubIssues(
        {
          project: f.host.repository,
          base: f.host.base,
          prerequisites: [],
          readyPrerequisites: () =>
            Effect.succeed([{ issue: 4, pr: 104, commit: f.c, branch: 'C', prBase: 'third-base' }]),
          managedRebases: Effect.succeed(history),
          joins: { directory, binary: f.host.binary, projectId: 'project-id', ...f.host.mcp },
        },
        f.readGitHub
      );
      await Effect.runPromise(required(issues.reconcile)());
      expect(await readdir(join(directory, 'manual'))).toEqual([]);
    } finally {
      await f.close();
    }
  }
);
it(
  'surfaces a concurrent expected-head lease conflict during landing maintenance without overwriting the external tip',
  serviceCompositionTests,
  async () => {
    const f = await landedFixture();
    try {
      const hook = join(f.host.repository, '.git', 'hooks', 'pre-push');
      await writeFile(
        hook,
        `#!/bin/sh
while read local_ref local_sha remote_ref remote_sha; do
 if [ "$remote_ref" = "refs/heads/C" ]; then
  git --git-dir='${join(f.host.directory, 'remote.git')}' update-ref refs/heads/C ${f.d}
 fi
done
`
      );
      await chmod(hook, 0o700);
      if (!f.issues.reconcile || !f.issues.recoveries) throw new Error('Missing reconciliation');
      await expect(Effect.runPromise(f.issues.reconcile())).rejects.toMatchObject({
        operation: 'reconcile-prerequisite-joins',
      });
      const reopened = githubIssues({ ...f.config, prerequisites: [] }, f.readGitHub);
      if (!reopened.reconcile || !reopened.recoveries) throw new Error('Missing reconciliation');
      await Effect.runPromise(reopened.reconcile());
      expect(f.git('ls-remote', '--heads', 'origin', 'refs/heads/C').split(/\s/)[0]).toBe(f.d);
      expect(await Effect.runPromise(reopened.recoveries())).toContainEqual(
        expect.objectContaining({
          active: false,
          progress: expect.stringContaining('head-conflict'),
        })
      );
    } finally {
      await f.close();
    }
  }
);
it.each(['closed', 'head', 'base', 'base-default', 'base-default-parents'] as const)(
  'surfaces post-maintenance %s changes while retaining healthy issue review associations',
  serviceCompositionTests,
  async (kind) => {
    const f = await landedFixture();
    const intent = (issue: number, branch: string, base: string, prBase: string) => ({
      id: branch,
      issue,
      issueUrl: `https://github.com/rafaeltab/wallpaperdb/issues/${issue}`,
      branch,
      base,
      prBase,
      context: '',
      createdAt: 0,
      expectedStage: 'implementation' as const,
    });
    const bIntent = intent(2, 'B', f.a, 'A');
    const dIntent = intent(3, 'D', f.b, 'B');
    const cIntent = intent(4, 'C', f.a, 'A');
    const commands = [bIntent, dIntent, cIntent];
    try {
      reuseGitAncestry(f.host.repository);
      if (!f.issues.reconcile) throw new Error('Missing reconciliation');
      await Effect.runPromise(f.issues.reconcile());
      const assertions: import('../src/adapters/github/index.js').VerifiedPrerequisite[] =
        f.config.prerequisites.slice(0, 1);
      const observed = [];
      for (const command of commands) {
        const pr = await Effect.runPromise(f.issues.pullRequest(command));
        if (pr.kind !== 'found') throw new Error('Missing maintained publication');
        expect(pr.ready).toBe(true);
        observed.push(pr);
        assertions.push({
          issue: command.issue,
          pr: command.issue + 100,
          commit: pr.commit,
          reviewedCommit: pr.reviewedCommit,
          parent: pr.parent,
          prBase: pr.base,
          branch: command.branch,
        });
      }
      const live = JSON.parse(await readFile(join(f.host.directory, 'join-live.json'), 'utf8'));
      if (kind === 'closed') live.prs[104].state = 'CLOSED';
      if (kind === 'base') live.prs[104].base = 'A';
      if (kind.startsWith('base-default')) live.prs[104].base = 'main';
      if (kind === 'head') f.git('push', '--force', 'origin', `${f.d}:refs/heads/C`);
      await writeFile(join(f.host.directory, 'join-live.json'), JSON.stringify(live));
      const issues = githubIssues({ ...f.config, prerequisites: assertions }, f.readGitHub);
      if (!issues.reconcile || !issues.recoveries) throw new Error('Missing reconciliation');
      const before = (await f.host.calls()).filter(
        (call) => call.args[0] === 'pr' && call.args[1] === 'edit'
      ).length;
      await Effect.runPromise(issues.reconcile());
      expect(await Effect.runPromise(issues.pullRequest(bIntent))).toMatchObject({
        ready: true,
        reviewedCommit: f.b,
        commit: observed[0]?.commit,
      });
      expect(await Effect.runPromise(issues.pullRequest(dIntent))).toMatchObject({
        ready: true,
        reviewedCommit: f.d,
        commit: observed[1]?.commit,
      });
      expect(await Effect.runPromise(issues.pullRequest(cIntent))).toMatchObject({
        ready: false,
        landed: false,
        manualRecovery: true,
      });
      expect(await Effect.runPromise(issues.recoveries())).toContainEqual(
        expect.objectContaining({
          issue: 4,
          active: false,
          progress: expect.stringContaining('manual recovery'),
        })
      );
      expect(f.git('ls-remote', '--heads', 'origin', 'refs/heads/B').split(/\s/)[0]).toBe(
        observed[0]?.commit
      );
      expect(f.git('ls-remote', '--heads', 'origin', 'refs/heads/C').split(/\s/)[0]).toBe(
        kind === 'head' ? f.d : observed[2]?.commit
      );
      expect(
        (await f.host.calls()).filter((call) => call.args[0] === 'pr' && call.args[1] === 'edit')
      ).toHaveLength(before);
      if (kind.startsWith('base-default')) {
        live.prs[104].base = 'D';
        await writeFile(join(f.host.directory, 'join-live.json'), JSON.stringify(live));
        expect(await Effect.runPromise(issues.pullRequest(cIntent))).toMatchObject({ ready: true });
        live.prs[104].base = 'main';
        await writeFile(join(f.host.directory, 'join-live.json'), JSON.stringify(live));
        expect(await Effect.runPromise(issues.pullRequest(cIntent))).toMatchObject({
          ready: false,
          manualRecovery: true,
        });
        await Effect.runPromise(issues.recoveries());
      }
      if (kind === 'base' || kind.startsWith('base-default')) {
        const b = observed[0];
        const d = observed[1];
        if (!b || !d) throw new Error('Missing maintained parents');
        f.git('switch', 'main');
        f.git('cherry-pick', b.commit);
        const mergedB = f.git('rev-parse', 'HEAD');
        const merges: Record<string, { merge: string; head: string }> = {
          102: { merge: mergedB, head: b.commit },
        };
        Object.assign(live.prs[102], { state: 'MERGED', base: 'main' });
        if (kind === 'base-default-parents') {
          f.git('cherry-pick', d.commit);
          merges['103'] = { merge: f.git('rev-parse', 'HEAD'), head: d.commit };
          Object.assign(live.prs[103], { state: 'MERGED', base: 'main' });
        }
        f.git('push', 'origin', 'main');
        f.git('switch', '--detach', f.host.base);
        await writeFile(join(f.host.directory, 'join-live.json'), JSON.stringify(live));
        await saveLanding(f, { join: live, landing: { merge: f.merged, head: f.a, merges } });
        await Effect.runPromise(issues.reconcile());
        expect(f.git('ls-remote', '--heads', 'origin', 'refs/heads/D').split(/\s/)[0]).toBe(
          d.commit
        );
        expect(f.git('ls-remote', '--heads', 'origin', 'refs/heads/C').split(/\s/)[0]).toBe(
          observed[2]?.commit
        );
        expect(
          (await f.host.calls()).filter((call) => call.args[0] === 'pr' && call.args[1] === 'edit')
        ).toHaveLength(before);
        expect(await Effect.runPromise(issues.pullRequest(cIntent))).toMatchObject({
          ready: false,
          manualRecovery: true,
        });
        expect(await Effect.runPromise(issues.recoveries())).toContainEqual(
          expect.objectContaining({
            issue: 4,
            active: false,
            progress: expect.stringContaining('manual recovery'),
          })
        );
      }
    } finally {
      await f.close();
    }
  }
);
it.each([
  { completed: false, legacy: false },
  { completed: true, legacy: false },
  { completed: true, legacy: true },
  { completed: true, legacy: true, missingBoundary: true },
  { completed: true, legacy: false, unchanged: true },
])('reconciles an owned CI repair after replay %j', serviceCompositionTests, async (options) => {
  const { completed, legacy } = options;
  const f = await fixture({ ciFails: !completed });
  try {
    if ('unchanged' in options) reuseGitAncestry(f.host.repository);
    await Effect.runPromise(required(f.issues.prepare)(5));
    if (legacy) {
      const root = join(f.host.directory, 'joins');
      const key = (await readdir(root)).find((value) => /^[a-f0-9]{64}$/.test(value));
      if (!key) throw new Error('Missing legacy journal');
      const name = join(root, key, 'intent.json');
      const operation = JSON.parse(await readFile(name, 'utf8'));
      delete operation.boundary;
      await writeFile(name, JSON.stringify(operation));
      if ('missingBoundary' in options) await unlink(join(root, key, 'boundary.json'));
    }
    const path = join(f.host.directory, 'join-live.json');
    let live = JSON.parse(await readFile(path, 'utf8'));
    live.newCI = 'FAILURE';
    await writeFile(path, JSON.stringify(live));
    const intent = {
      id: 'C-job',
      issue: 4,
      issueUrl: 'https://github.com/rafaeltab/wallpaperdb/issues/4',
      base: f.host.base,
      branch: 'C',
      context: '',
      createdAt: 0,
      expectedStage: 'implementation' as const,
    };
    const observed = await Effect.runPromise(f.issues.pullRequest(intent));
    expect(observed).toMatchObject({
      kind: 'found',
      ci: { failed: true },
      reviewedCommit: f.c,
      ready: false,
    });
    if (observed.kind !== 'found' || !f.issues.repairReplay)
      throw new Error('Missing owned repair');
    expect(await Effect.runPromise(f.issues.repairReplay(intent, 'a'.repeat(40)))).toBe(false);
    await saveLanding(f, {
      ...JSON.parse(await readFile(f.host.configFile, 'utf8')),
      joinWriter: true,
    });
    expect(await Effect.runPromise(f.issues.repairReplay(intent, observed.commit))).toBe(false);
    await saveLanding(f, {
      ...JSON.parse(await readFile(f.host.configFile, 'utf8')),
      joinWriter: 'completed',
    });
    expect(await Effect.runPromise(f.issues.repairReplay(intent, observed.commit))).toBe(true);
    f.git('switch', '--detach', observed.commit);
    await writeFile(join(f.host.repository, 'repair.txt'), 'fixed CI');
    f.git('add', '.');
    f.git('commit', '-m', 'repair C');
    const repaired = f.git('rev-parse', 'HEAD');
    f.git(
      'push',
      `--force-with-lease=refs/heads/C:${observed.commit}`,
      'origin',
      `${repaired}:refs/heads/C`
    );
    expect(await Effect.runPromise(f.issues.repairReplay(intent, observed.commit, repaired))).toBe(
      false
    );
    live = JSON.parse(await readFile(path, 'utf8'));
    live.newCI = 'SUCCESS';
    await writeFile(path, JSON.stringify(live));
    expect(await Effect.runPromise(f.issues.repairReplay(intent, observed.commit, repaired))).toBe(
      true
    );
    expect(await Effect.runPromise(f.reopen().pullRequest(intent))).toMatchObject({
      commit: repaired,
      maintenancePending: true,
      ready: false,
      reviewedCommit: f.c,
    });
    await Effect.runPromise(required(f.reopen().reconcile)());
    expect(await Effect.runPromise(f.reopen().pullRequest(intent))).toMatchObject({
      commit: repaired,
      ready: true,
      reviewedCommit: f.c,
    });
    expect(await Effect.runPromise(f.reopen().inspect(5))).toMatchObject({
      blockersReady: true,
      prerequisite: { base: repaired },
    });
    expect(f.git('show', `${repaired}:repair.txt`)).toBe('fixed CI');
    if ('unchanged' in options) {
      for (let cycle = 0; cycle < 2; cycle++) {
        const failed = JSON.parse(await readFile(path, 'utf8'));
        failed.newCI = 'FAILURE';
        await writeFile(path, JSON.stringify(failed));
        expect(await Effect.runPromise(required(f.reopen().repairReplay)(intent, repaired))).toBe(
          true
        );
        failed.newCI = 'SUCCESS';
        await writeFile(path, JSON.stringify(failed));
        expect(
          await Effect.runPromise(required(f.reopen().repairReplay)(intent, repaired, repaired))
        ).toBe(true);
        await Effect.runPromise(required(f.reopen().reconcile)());
        expect(await Effect.runPromise(f.reopen().pullRequest(intent))).toMatchObject({
          commit: repaired,
          ready: true,
          reviewedCommit: f.c,
        });
        expect(
          await Effect.runPromise(required(f.reopen().repairReplay)(intent, repaired, repaired))
        ).toBe(true);
      }
    }

    expect(await Effect.runPromise(f.issues.repairReplay(intent, observed.commit, repaired))).toBe(
      true
    );
  } finally {
    await f.close();
  }
});

it(
  'preserves operator edits in the interrupted automatic conflict worktree during agent handoff',
  serviceCompositionTests,
  async () => {
    const f = await fixture({ conflict: true, restack: { outcome: 'SIMPLE' } });
    try {
      await Effect.runPromise(f.issues.prepare?.(5) ?? Effect.void);
      const path = f
        .git('worktree', 'list', '--porcelain')
        .split('\n')
        .find((line) => line.startsWith('worktree ') && line.includes('/replay-'))
        ?.slice(9);
      if (!path) throw new Error('Missing automatic attempt');
      await writeFile(join(path, 'shared.txt'), 'operator resolution must survive');
      await Effect.runPromise(f.reopen().prepare?.(5) ?? Effect.void);
      expect(await readFile(join(path, 'shared.txt'), 'utf8')).toBe(
        'operator resolution must survive'
      );
      expect((await Effect.runPromise(f.reopen().inspect(5))).blockersReady).toBe(false);
      expect(f.git('ls-remote', '--heads', 'origin', 'refs/heads/C').split(/\s/)[0]).toBe(f.c);
    } finally {
      await f.close();
    }
  }
);

it(
  'restacks descendants of an accepted middle replay repair without losing the repair or replaying landed A',
  serviceCompositionTests,
  async () => {
    const f = await landedFixture();
    try {
      reuseGitAncestry(
        f.host.repository,
        inProcessT3Reads(f.host.repository, new Map([[f.host.binary, f.host.configFile]]))
      );
      await Effect.runPromise(required(f.issues.reconcile)());
      const intent = {
        id: 'B-job',
        issue: 2,
        issueUrl: 'https://github.com/rafaeltab/wallpaperdb/issues/2',
        base: f.host.base,
        branch: 'B',
        context: '',
        createdAt: 0,
        expectedStage: 'implementation' as const,
      };
      const pr = await Effect.runPromise(f.issues.pullRequest(intent));
      if (pr.kind !== 'found') throw new Error('Missing B');
      expect(await Effect.runPromise(required(f.issues.repairReplay)(intent, pr.commit))).toBe(
        true
      );
      f.git('switch', '--detach', pr.commit);
      await writeFile(join(f.host.repository, 'fix-B.txt'), 'fixed B');
      f.git('add', '.');
      f.git('commit', '-m', 'repair B');
      const repaired = f.git('rev-parse', 'HEAD');
      f.git(
        'push',
        `--force-with-lease=refs/heads/B:${pr.commit}`,
        'origin',
        `${repaired}:refs/heads/B`
      );
      expect(
        await Effect.runPromise(required(f.issues.repairReplay)(intent, pr.commit, repaired))
      ).toBe(true);
      await Effect.runPromise(required(f.issues.reconcile)());
      const child = await Effect.runPromise(
        f.issues.pullRequest({ ...intent, issue: 4, branch: 'C' })
      );
      expect(child).toMatchObject({ ready: true, reviewedCommit: f.c });
      if (child.kind !== 'found') throw new Error('Missing C');
      expect(f.git('show', `${child.commit}:fix-B.txt`)).toBe('fixed B');
      expect(f.git('merge-base', '--is-ancestor', repaired, child.commit)).toBe('');
      expect(f.git('rev-list', '--merges', `${f.merged}..${child.commit}`)).toBe('');
      expect(f.git('log', '--format=%s', `${f.merged}..${child.commit}`)).toBe('C\nD\nrepair B\nB');
    } finally {
      await f.close();
    }
  }
);

it.each(['SIMPLE', 'COMPLEX'] as const)(
  'recovers %s conflicts in descendants of a CI repair',
  serviceCompositionTests,
  async (outcome) => {
    const f = await landedFixture({ conflict: true, restack: { outcome, review: true } });
    try {
      const readT3 = inProcessT3Reads(
        f.host.repository,
        new Map([[f.host.binary, f.host.configFile]])
      );
      reuseGitAncestry(
        f.host.repository,
        reuseLooseRemoteHeads(f.host.repository, f.looseHeadOrigin, readT3)
      );
      for (let i = 0; i < 3; i++) await Effect.runPromise(required(f.issues.reconcile)());
      const intent = {
        id: 'B-job',
        issue: 2,
        issueUrl: 'https://github.com/rafaeltab/wallpaperdb/issues/2',
        base: f.host.base,
        branch: 'B',
        context: '',
        createdAt: 0,
        expectedStage: 'implementation' as const,
      };
      const pr = await Effect.runPromise(f.issues.pullRequest(intent));
      if (pr.kind !== 'found') throw new Error('Missing B');
      expect(await Effect.runPromise(required(f.issues.repairReplay)(intent, pr.commit))).toBe(
        true
      );
      f.git('switch', '--detach', pr.commit);
      await writeFile(join(f.host.repository, 'shared.txt'), 'B repaired behavior');
      f.git('add', '.');
      f.git('commit', '-m', 'repair B');
      const repaired = f.git('rev-parse', 'HEAD');
      f.git(
        'push',
        `--force-with-lease=refs/heads/B:${pr.commit}`,
        'origin',
        `${repaired}:refs/heads/B`
      );
      const results = [];
      for (let i = 0; i < 8; i++) {
        results.push(
          await Effect.runPromise(required(f.issues.repairReplay)(intent, pr.commit, repaired))
        );
        const recovering = await Effect.runPromise(required(f.issues.recoveries)());
        if (i === 0)
          expect(recovering).toContainEqual(expect.objectContaining({ issue: 3, active: true }));
        if (i === 0) {
          const root = join(f.host.directory, 'joins');
          const scratch = (await readdir(root)).find((name) => name.startsWith('repair-replay-'));
          if (!scratch) throw new Error('Missing active scratch');
          const path = join(root, scratch, 'owner.json');
          const saved = await readFile(path, 'utf8');
          const deliveries = async () =>
            (await f.host.calls()).filter(
              (call) => call.args[0] === 'thread' && ['start', 'send'].includes(call.args[1] ?? '')
            ).length;
          const before = await deliveries();
          await unlink(path);
          expect(
            await Effect.runPromise(required(f.reopen().repairReplay)(intent, pr.commit, repaired))
          ).toBe(false);
          await writeFile(path, JSON.stringify({ ...JSON.parse(saved), head: f.host.base }));
          expect(
            await Effect.runPromise(required(f.reopen().repairReplay)(intent, pr.commit, repaired))
          ).toBe(false);
          expect(await deliveries()).toBe(before);
          await writeFile(path, saved);
        }
      }
      expect(results.at(-1)).toBe(true);
      await Effect.runPromise(required(f.issues.reconcile)());
      const child = await Effect.runPromise(
        f.issues.pullRequest({ ...intent, issue: 4, branch: 'C' })
      );
      expect(child).toMatchObject({ ready: true, reviewedCommit: f.c });
      if (child.kind !== 'found') throw new Error('Missing C');
      expect(f.git('merge-base', '--is-ancestor', repaired, child.commit)).toBe('');
      expect(
        (await Effect.runPromise(required(f.issues.recoveries)())).every(
          (value) => value.active !== true
        )
      ).toBe(true);
      const childIntent = { ...intent, issue: 4, branch: 'C' };
      expect(
        await Effect.runPromise(required(f.reopen().repairReplay)(childIntent, child.commit))
      ).toBe(true);
      expect(
        (await Effect.runPromise(required(f.reopen().recoveries)())).filter((value) => value.active)
      ).toEqual([]);
      const root = join(f.host.directory, 'joins');
      const scratch = (await readdir(root)).find((name) => name.startsWith('repair-replay-'));
      if (!scratch) throw new Error('Missing repair scratch');
      const ownerPath = join(root, scratch, 'owner.json');
      const owner = JSON.parse(await readFile(ownerPath, 'utf8'));
      const parent = join(root, owner.parent);
      const successor = JSON.parse(
        await readFile(join(parent, `repair-${owner.generation}.json`), 'utf8')
      );
      const completion = join(parent, `complete-${successor.generation}.json`);
      await rename(completion, `${completion}.pending`);
      expect(await Effect.runPromise(required(f.reopen().recoveries)())).toContainEqual(
        expect.objectContaining({ issue: 4, active: true })
      );
      await rename(`${completion}.pending`, completion);
      await rename(ownerPath, `${ownerPath}.legacy`);
      expect(await Effect.runPromise(required(f.reopen().recoveries)())).toContainEqual(
        expect.objectContaining({ issue: 4, active: true })
      );
      await rename(`${ownerPath}.legacy`, ownerPath);
      expect(
        await Effect.runPromise(
          required(f.reopen().repairReplay)(childIntent, child.commit, child.commit)
        )
      ).toBe(true);
      await Effect.runPromise(required(f.reopen().reconcile)());
      expect(
        await Effect.runPromise(required(f.reopen().repairReplay)(childIntent, child.commit))
      ).toBe(true);
      expect(
        (await Effect.runPromise(required(f.reopen().recoveries)())).filter((value) => value.active)
      ).toEqual([]);
      expect(
        await Effect.runPromise(
          required(f.reopen().repairReplay)(childIntent, child.commit, child.commit)
        )
      ).toBe(true);
      await Effect.runPromise(required(f.reopen().reconcile)());
      const generations = (await readdir(root)).filter(
        (name) => name.startsWith('repair-replay-') && name.endsWith(`-${child.commit}`)
      );
      expect(generations).toHaveLength(2);
    } finally {
      await f.close();
    }
  }
);

it.each([false, true])(
  'reconciles legacy landing facts only with authenticated closed proof, verified=%s',
  serviceCompositionTests,
  async (verified) => {
    const f = await landedFixture();
    try {
      await Effect.runPromise(required(f.issues.reconcile)());
      const root = join(f.host.directory, 'joins');
      const key = (await readdir(root)).find((value) => /^[a-f0-9]{64}$/.test(value));
      if (!key) throw new Error('Missing landing journal');
      const name = join(root, key, 'intent.json');
      const operation = JSON.parse(await readFile(name, 'utf8'));
      delete operation.boundary;
      await writeFile(name, JSON.stringify(operation));
      await unlink(join(root, key, 'boundary.json'));
      if (!verified) {
        const config = JSON.parse(await readFile(f.host.configFile, 'utf8'));
        config.landedPrerequisites[1] = [];
        await f.host.save(config);
      }
      const intent = {
        id: 'C',
        issue: 4,
        issueUrl: 'https://github.com/rafaeltab/wallpaperdb/issues/4',
        branch: 'C',
        base: f.host.base,
        prBase: 'D',
        context: '',
        createdAt: 0,
        expectedStage: 'implementation' as const,
      };
      const before = f.git('ls-remote', '--heads', 'origin', 'refs/heads/C');
      const current = githubIssues(f.config);
      expect(await Effect.runPromise(current.pullRequest(intent))).toMatchObject({
        ready: verified,
        reviewedCommit: f.c,
      });
      await Effect.runPromise(required(current.reconcile)());
      expect(f.git('ls-remote', '--heads', 'origin', 'refs/heads/C')).toBe(before);
      expect(await Effect.runPromise(githubIssues(f.config).pullRequest(intent))).toMatchObject({
        ready: verified,
      });
    } finally {
      await f.close();
    }
  }
);

it.each(['branch:C', 'group:9'])(
  'respects the current successor writer before repair of %s',
  serviceCompositionTests,
  async (resource) => {
    const f = await fixture({ groups: true });
    try {
      await Effect.runPromise(required(f.issues.prepare)(5));
      const root = join(f.host.directory, 'joins');
      const original = (await readdir(root)).find((n) => /^[a-f0-9]{64}$/.test(n));
      if (!original) throw new Error('Missing completed operation');
      const successor = createHash('sha256')
        .update(JSON.stringify([4, 6]))
        .digest('hex');
      await mkdir(join(root, successor));
      await writeFile(join(root, successor, 'request.json'), JSON.stringify({ numbers: [4, 6] }));
      const claims = join(root, 'writers', createHash('sha256').update(resource).digest('hex'));
      await writeFile(join(claims, 'writer-1.json'), JSON.stringify({ key: successor }));
      const state = join(f.host.directory, 'join-live.json');
      const live = JSON.parse(await readFile(state, 'utf8'));
      live.newCI = 'FAILURE';
      await writeFile(state, JSON.stringify(live));
      const intent = {
        id: 'C-job',
        issue: 4,
        issueUrl: 'https://github.com/rafaeltab/wallpaperdb/issues/4',
        base: f.host.base,
        branch: 'C',
        context: '',
        createdAt: 0,
        expectedStage: 'implementation' as const,
      };
      const observed = await Effect.runPromise(f.issues.pullRequest(intent));
      if (observed.kind !== 'found') throw new Error('Missing replay');
      expect(
        await Effect.runPromise(required(f.reopen().repairReplay)(intent, observed.commit))
      ).toBe(false);
      expect(
        (await readdir(join(root, original))).filter((n) => n.startsWith('repair-request-'))
      ).toEqual([]);
      expect(f.git('ls-remote', '--heads', 'origin', 'refs/heads/C').split(/\s/)[0]).toBe(
        observed.commit
      );
    } finally {
      await f.close();
    }
  }
);

it.each([false, true])(
  'holds repair ownership through restart and generation completion, pending=%s',
  serviceCompositionTests,
  async (pending) => {
    const f = await fixture({ ciFails: pending, groups: true });
    try {
      if (pending) reuseGitAncestry(f.host.repository);
      await Effect.runPromise(required(f.issues.prepare)(5));
      const root = join(f.host.directory, 'joins');
      const original = (await readdir(root)).find((n) => /^[a-f0-9]{64}$/.test(n));
      if (!original) throw new Error('Missing operation');
      const saved = JSON.parse(await readFile(join(root, original, 'intent.json'), 'utf8'));
      const state = join(f.host.directory, 'join-live.json');
      const fail = JSON.parse(await readFile(state, 'utf8'));
      fail.newCI = 'FAILURE';
      await writeFile(state, JSON.stringify(fail));
      const intent = {
        id: 'C-job',
        issue: 4,
        issueUrl: 'https://github.com/rafaeltab/wallpaperdb/issues/4',
        base: f.host.base,
        branch: 'C',
        context: '',
        createdAt: 0,
        expectedStage: 'implementation' as const,
      };
      const observed = await Effect.runPromise(f.issues.pullRequest(intent));
      if (observed.kind !== 'found') throw new Error('Missing replay');
      const retainedPublication = () =>
        Effect.runPromise(required(f.reopen().retainedPublicationPending)(['C']));
      expect(await retainedPublication()).toBe(false);
      expect(
        await Effect.runPromise(required(f.issues.repairReplay)(intent, observed.commit))
      ).toBe(true);
      const claims = join(root, 'writers', createHash('sha256').update('branch:C').digest('hex'));
      const owner = async () => {
        const names = (await readdir(claims))
          .filter((n) => /^writer-\d+.json$/.test(n))
          .sort((a, b) => Number(a.match(/\d+/)?.[0]) - Number(b.match(/\d+/)?.[0]));
        return JSON.parse(await readFile(join(claims, required(names.at(-1))), 'utf8')).key;
      };
      const active = await owner();
      expect(active).not.toBe(original);
      expect(await retainedPublication()).toBe(true);
      for (const group of saved.groups) {
        const dir = join(
          root,
          'writers',
          createHash('sha256').update(`group:${group.number}`).digest('hex')
        );
        const records = await readdir(dir);
        const owners = await Promise.all(
          records.map(async (name) => JSON.parse(await readFile(join(dir, name), 'utf8')).key)
        );
        expect(owners.at(-1)).toBe(active);
      }
      expect(
        await Effect.runPromise(required(f.reopen().repairReplay)(intent, observed.commit))
      ).toBe(true);
      expect(await owner()).toBe(active);
      expect(
        (await readdir(join(root, original))).filter((n) => n.startsWith('repair-request-'))
      ).toHaveLength(1);
      const numbers = [6, 7];
      const competitor = createHash('sha256').update(JSON.stringify(numbers)).digest('hex');
      await mkdir(join(root, competitor));
      await writeFile(join(root, competitor, 'request.json'), JSON.stringify({ numbers }));
      await writeFile(join(root, competitor, 'seed.json'), JSON.stringify(saved.layers));
      await Effect.runPromise(required(f.reopen().reconcile)());
      expect(await owner()).toBe(active);
      f.git('switch', '--detach', observed.commit);
      await writeFile(join(f.host.repository, 'repair.txt'), 'fixed');
      f.git('add', '.');
      f.git('commit', '-m', 'repair');
      const fixed = f.git('rev-parse', 'HEAD');
      f.git(
        'push',
        `--force-with-lease=refs/heads/C:${observed.commit}`,
        'origin',
        `${fixed}:refs/heads/C`
      );
      expect(
        await Effect.runPromise(required(f.reopen().repairReplay)(intent, observed.commit, fixed))
      ).toBe(false);
      expect(await owner()).toBe(active);
      const pass = JSON.parse(await readFile(state, 'utf8'));
      pass.newCI = 'SUCCESS';
      await writeFile(state, JSON.stringify(pass));
      expect(
        await Effect.runPromise(required(f.reopen().repairReplay)(intent, observed.commit, fixed))
      ).toBe(true);
      expect(await owner()).toBe(active);
      await Effect.runPromise(required(f.reopen().reconcile)());
      await Effect.runPromise(required(f.reopen().reconcile)());
      expect(await owner()).toBe(competitor);
      const failedAgain = JSON.parse(await readFile(state, 'utf8'));
      failedAgain.newCI = 'FAILURE';
      await writeFile(state, JSON.stringify(failedAgain));
      expect(await Effect.runPromise(required(f.reopen().repairReplay)(intent, fixed))).toBe(false);
      expect(await owner()).toBe(competitor);
      expect(f.git('ls-remote', '--heads', 'origin', 'refs/heads/C').split(/\s/)[0]).toBe(fixed);
      expect(await readFile(join(f.host.repository, 'repair.txt'), 'utf8')).toBe('fixed');
    } finally {
      await f.close();
    }
  }
);

it.each(['review', 'publication', 'ci'] as const)(
  'retains certified replay ancestry for the subsequent %s stage',
  serviceCompositionTests,
  async (stage) => {
    const f = await fixture();
    try {
      const a = f.git('rev-parse', 'A');
      f.git('switch', '-c', 'replacement', f.host.base);
      await writeFile(join(f.host.repository, 'upstream.txt'), 'upstream');
      f.git('add', '.');
      f.git('commit', '-m', 'upstream');
      f.git('cherry-pick', a);
      const parent = f.git('rev-parse', 'HEAD');
      f.git('cherry-pick', f.c);
      const replay = f.git('rev-parse', 'HEAD');
      const owning = join(f.host.directory, 'owning');
      f.git('worktree', 'add', owning, '-b', 'owned-C', replay);
      const intent = {
        id: 'C',
        issue: 4,
        issueUrl: 'https://github.com/rafaeltab/wallpaperdb/issues/4',
        base: a,
        prBase: 'A',
        branch: 'owned-C',
        context: '',
        createdAt: 0,
        expectedStage: 'implementation' as const,
      };
      const request = {
        index: 5,
        stage,
        threadId: 'owner-C',
        commit: replay,
        previousRunId: 'repair',
        ordinal: 5,
        comparison: { base: parent, prBase: 'main', previousHead: f.c, owningHeads: [f.c, replay] },
      };
      const config = JSON.parse(await readFile(f.host.configFile, 'utf8'));
      await f.host.save({ ...config, joinWriter: false });
      await writeFile(
        join(f.host.directory, 'resource.json'),
        JSON.stringify({
          threadId: 'owner-C',
          title: 'Factory C',
          projectId: 'project-id',
          providerInstanceId: 'codex',
          model: 'gpt-6.1-sol',
          branch: 'owned-C',
          worktreePath: owning,
          status: 'completed',
          latestRunId: 'repair',
          runCount: 4,
          pendingRequestCount: 0,
        })
      );
      const execution = t3Execution({
        ...f.host.mcp,
        project: f.host.repository,
        projectId: 'project-id',
        binary: f.host.binary,
      });
      for (const context of [undefined, { ...request, stage: 'implementation' as const }])
        expect(await Effect.runPromise(execution.observe(intent, context))).toMatchObject({
          kind: 'found',
        });
      expect(
        await Effect.runPromise(execution.observe(intent, { ...request, threadId: 'unrelated' }))
      ).toEqual({ kind: 'ambiguous' });
      expect(
        await Effect.runPromise(
          execution.inspectStage(intent, { ...request, stage: 'implementation' })
        )
      ).not.toMatchObject({ accepted: true });
      expect(
        await Effect.runPromise(execution.observe(intent, { ...request, stage: 'babysitting' }))
      ).toMatchObject({ kind: 'found' });
      expect(await Effect.runPromise(execution.observe(intent, request))).toMatchObject({
        kind: 'found',
      });
      if (stage !== 'ci') {
        await writeFile(join(owning, 'dirty.txt'), 'dirty');
        await expect(Effect.runPromise(execution.sendStage(intent, request))).rejects.toMatchObject(
          { _tag: 'Unavailable' }
        );
        await unlink(join(owning, 'dirty.txt'));
        await Effect.runPromise(execution.sendStage(intent, request));
        expect(
          (await f.host.calls()).filter(
            (call) =>
              ['send', 't3_thread_send'].includes(call.args[1]) && !call.args.includes('--help')
          )
        ).toHaveLength(1);
      }
    } finally {
      await f.close();
    }
  }
);

it.each([
  { retired: false, pending: false, liveCiPolicy: false },
  { retired: true, pending: false, liveCiPolicy: false },
  { retired: false, pending: true, liveCiPolicy: false },
  { retired: true, pending: true, liveCiPolicy: false },
  { retired: true, pending: false, liveCiPolicy: true },
])(
  'admits owned CI repair across authenticated target retirement: %j',
  serviceCompositionTests,
  async ({ retired, pending, liveCiPolicy }) => {
    let ignored: readonly string[] = [];
    const f = await fixture({ groups: true, ignoredCiChecks: Effect.sync(() => ignored) });
    try {
      reuseGitAncestry(f.host.repository);
      await Effect.runPromise(required(f.issues.prepare)(5));
      const intent = {
        id: 'C-job',
        issue: 4,
        issueUrl: 'https://github.com/rafaeltab/wallpaperdb/issues/4',
        base: f.host.base,
        prBase: 'A',
        branch: 'C',
        context: '',
        createdAt: 0,
        expectedStage: 'implementation' as const,
      };
      const before = await Effect.runPromise(f.issues.pullRequest(intent));
      if (before.kind !== 'found') throw new Error('Missing replay');
      const path = join(f.host.directory, 'join-live.json');
      const live = JSON.parse(await readFile(path, 'utf8'));
      if (pending) {
        live.newCI = 'FAILURE';
        await writeFile(path, JSON.stringify(live));
        expect(
          await Effect.runPromise(required(f.reopen().repairReplay)(intent, before.commit))
        ).toBe(true);
        live.newCI = 'SUCCESS';
        await writeFile(path, JSON.stringify(live));
      }
      if (retired) {
        f.git('switch', 'main');
        f.git('merge', '--ff-only', 'D');
        f.git('switch', '--detach', f.host.base);
        f.git('push', 'origin', 'main');
        f.git('push', 'origin', '--delete', 'D');
        Object.assign(live.prs[103], { state: 'MERGED', head: f.d, base: 'main' });
        live.prs[104].base = 'main';
        await writeFile(path, JSON.stringify(live));
        const config = JSON.parse(await readFile(f.host.configFile, 'utf8'));
        await f.host.save({
          ...config,
          issueStates: { 3: 'CLOSED' },
          landing: { pr: 103, merge: f.d, head: f.d },
          defaultBranch: { name: 'main', tip: f.d },
          landedPrerequisites: { 3: [103] },
          mergedPrerequisites: {
            103: {
              merged: true,
              merge_commit_sha: f.d,
              head: { sha: f.d },
              html_url: 'https://github.com/rafaeltab/wallpaperdb/pull/103',
              base: { ref: 'main', repo: { full_name: 'rafaeltab/wallpaperdb' } },
            },
          },
        });
      }
      if (retired && pending) {
        const root = join(f.host.directory, 'joins');
        const original = (await readdir(root)).find((value) => /^[a-f0-9]{64}$/.test(value));
        if (!original) throw new Error('Missing operation');
        const certificatePath = join(root, original, 'complete.json');
        const certificate = await readFile(certificatePath);
        await unlink(certificatePath);
        expect(
          await Effect.runPromise(required(f.reopen().repairReplay)(intent, before.commit))
        ).toBe(false);
        await writeFile(certificatePath, certificate);
      }
      expect(await Effect.runPromise(f.reopen().pullRequest(intent))).toMatchObject({
        ready: !pending,
        commit: before.commit,
        reviewedCommit: f.c,
      });
      expect(await Effect.runPromise(required(f.reopen().recoveries)())).not.toContainEqual(
        expect.objectContaining({ progress: expect.stringContaining('manual recovery') })
      );
      live.newCI = 'FAILURE';
      await writeFile(path, JSON.stringify(live));
      const observed = await Effect.runPromise(f.reopen().pullRequest(intent));
      expect(observed).toMatchObject({ ready: false, ci: { failed: true } });
      if (observed.kind !== 'found') throw new Error('Missing current publication');
      expect(observed.manualRecovery).not.toBe(true);
      const failingNames = liveCiPolicy ? observed.ci?.failingNames : undefined;
      if (liveCiPolicy && !failingNames?.length) throw new Error('Missing failing check names');
      const reserve = () =>
        Effect.runPromise(
          required(f.reopen().repairReplay)(
            intent,
            before.commit,
            undefined,
            undefined,
            failingNames
          )
        );
      const root = join(f.host.directory, 'joins');
      const original = (await readdir(root)).find((value) => /^[a-f0-9]{64}$/.test(value));
      if (!original) throw new Error('Missing operation');
      const comparisonRows = async () =>
        (await readdir(join(root, original))).filter((value) => value.startsWith('comparison-'));
      if (retired) {
        const successor = createHash('sha256')
          .update(JSON.stringify([4, 6]))
          .digest('hex');
        await mkdir(join(root, successor));
        await writeFile(join(root, successor, 'request.json'), JSON.stringify({ numbers: [4, 6] }));
        for (const resource of ['branch:C', 'group:9']) {
          const claims = join(root, 'writers', createHash('sha256').update(resource).digest('hex'));
          const ordinals = (await readdir(claims))
            .filter((name) => /^writer-\d+.json$/.test(name))
            .map((name) => Number(name.match(/\d+/)?.[0]));
          const name = join(claims, `writer-${Math.max(...ordinals) + 1}.json`);
          await writeFile(name, JSON.stringify({ key: successor }));
          expect(await reserve()).toBe(false);
          expect(await comparisonRows()).toEqual([]);
          await unlink(name);
        }
      }
      if (failingNames) {
        ignored = failingNames;
        expect(await reserve()).toBe(false);
        expect(await comparisonRows()).toEqual([]);
        ignored = [];
      }
      expect(await reserve()).toBe(true);
      if (retired) {
        const bindingPath = join(root, original, 'comparison-initial.json');
        const bindingBytes = await readFile(bindingPath, 'utf8');
        const binding = JSON.parse(bindingBytes);
        binding.current.replay[0].target = 'untrusted-target';
        await writeFile(bindingPath, JSON.stringify(binding));
        await expect(Effect.runPromise(f.reopen().pullRequest(intent))).rejects.toMatchObject({
          _tag: 'Unavailable',
        });
        await writeFile(bindingPath, bindingBytes);
      }
      expect(await reserve()).toBe(true);
      expect(await Effect.runPromise(f.reopen().pullRequest(intent))).toMatchObject({
        commit: before.commit,
        maintenancePending: true,
      });
      if (pending) {
        const recovered = JSON.parse(await readFile(path, 'utf8'));
        recovered.newCI = 'SUCCESS';
        await writeFile(path, JSON.stringify(recovered));
        expect(
          await Effect.runPromise(
            required(f.reopen().repairReplay)(intent, before.commit, before.commit)
          )
        ).toBe(true);
        await Effect.runPromise(required(f.reopen().reconcile)());
        expect(await Effect.runPromise(f.reopen().pullRequest(intent))).toMatchObject({
          ready: true,
          commit: before.commit,
          reviewedCommit: f.c,
        });
        recovered.newCI = 'FAILURE';
        await writeFile(path, JSON.stringify(recovered));
        expect(
          await Effect.runPromise(required(f.reopen().repairReplay)(intent, before.commit))
        ).toBe(true);
      }
      f.git('switch', '--detach', before.commit);
      await writeFile(join(f.host.repository, 'repair.txt'), 'repaired after target retirement');
      f.git('add', '.');
      f.git('commit', '-m', 'repair C');
      const repaired = f.git('rev-parse', 'HEAD');
      f.git(
        'push',
        `--force-with-lease=refs/heads/C:${before.commit}`,
        'origin',
        `${repaired}:refs/heads/C`
      );
      expect(
        await Effect.runPromise(required(f.reopen().repairReplay)(intent, before.commit, repaired))
      ).toBe(false);
      const passed = JSON.parse(await readFile(path, 'utf8'));
      passed.newCI = 'SUCCESS';
      await writeFile(path, JSON.stringify(passed));
      expect(
        await Effect.runPromise(required(f.reopen().repairReplay)(intent, before.commit, repaired))
      ).toBe(true);
      await Effect.runPromise(required(f.reopen().reconcile)());
      expect(await Effect.runPromise(f.reopen().pullRequest(intent))).toMatchObject({
        ready: true,
        commit: repaired,
        reviewedCommit: f.c,
      });
      expect(await Effect.runPromise(f.reopen().inspect(5))).toMatchObject({
        blockersReady: true,
        prerequisite: { base: repaired },
      });
      expect(
        await Effect.runPromise(required(f.reopen().repairReplay)(intent, before.commit, repaired))
      ).toBe(true);
      expect(f.git('show', `${repaired}:repair.txt`)).toBe('repaired after target retirement');
    } finally {
      await f.close();
    }
  }
);

it.each(['C', 'B'])(
  'retains a locally reviewed correction and reconciles its published replay head on %s',
  serviceCompositionTests,
  async (branch) => {
    const f = await landedFixture();
    try {
      const t3ReadConfigs = new Map([[f.host.binary, f.host.configFile]]);
      reuseGitAncestry(f.host.repository, inProcessT3Reads(f.host.repository, t3ReadConfigs));
      await Effect.runPromise(required(f.issues.reconcile)());
      const intent = {
        id: `${branch}-job`,
        issue: branch === 'C' ? 4 : 2,
        issueUrl: `https://github.com/rafaeltab/wallpaperdb/issues/${branch === 'C' ? 4 : 2}`,
        base: f.host.base,
        branch,
        context: '',
        createdAt: 0,
        expectedStage: 'implementation' as const,
      };
      const livePath = join(f.host.directory, 'join-live.json');
      const changeCI = async (value: string) => {
        const live = JSON.parse(await readFile(livePath, 'utf8'));
        live.newCI = value;
        await writeFile(livePath, JSON.stringify(live));
      };
      const start = await Effect.runPromise(f.issues.pullRequest(intent));
      if (start.kind !== 'found') throw new Error('Missing replay');
      await changeCI('FAILURE');
      expect(await Effect.runPromise(required(f.issues.repairReplay)(intent, start.commit))).toBe(
        true
      );
      f.git('switch', '--detach', start.commit);
      await writeFile(join(f.host.repository, 'fixed.txt'), 'CI correction');
      f.git('add', '.');
      f.git('commit', '-m', 'CI correction');
      const h1 = f.git('rev-parse', 'HEAD');
      f.git(
        'push',
        `--force-with-lease=refs/heads/${branch}:${start.commit}`,
        'origin',
        `${h1}:refs/heads/${branch}`
      );
      await changeCI('SUCCESS');
      expect(
        await Effect.runPromise(required(f.issues.repairReplay)(intent, start.commit, h1))
      ).toBe(true);
      await Effect.runPromise(required(f.reopen().reconcile)());
      await writeFile(join(f.host.repository, 'review.txt'), 'authorized correction');
      f.git('add', '.');
      f.git('commit', '-m', 'review correction');
      const h2 = f.git('rev-parse', 'HEAD');
      const owning = join(f.host.directory, 'review-owner');
      f.git('worktree', 'add', owning, branch);
      execFileSync('git', ['-C', owning, 'reset', '--hard', h2]);
      const execution = t3Execution({
        ...f.host.mcp,
        binary: f.host.binary,
        project: f.host.repository,
        projectId: 'project-id',
      });
      const authority = async (stage: 'review' | 'publication', commit = h2, attempt = 0) => {
        const index = (stage === 'review' ? 5 : 6) + attempt;
        const runId = `${stage}-run-${attempt}`;
        const request: import('../src/capabilities/job/index.js').StageRequest = {
          stage,
          index,
          ordinal: index,
          previousRunId: attempt
            ? `${stage}-run-${attempt - 1}`
            : stage === 'review'
              ? 'babysitting-run'
              : 'review-run-0',
          threadId: 'review-owner',
          commit: stage === 'review' ? h1 : commit,
          comparison: {
            base: required(start.parent),
            prBase: required(start.base),
            previousHead: stage === 'publication' ? h1 : (start.previousHead ?? start.commit),
          },
        };
        const config = JSON.parse(await readFile(f.host.configFile, 'utf8'));
        await f.host.save({
          ...config,
          joinWriter: false,
          messages: [
            { role: 'user', text: `Factory instruction ${intent.id}:${index}.` },
            {
              role: 'assistant',
              runId,
              text: JSON.stringify({
                version: 1,
                kind: 'state',
                jobId: intent.id,
                implemented: String(intent.issue),
                base: start.parent,
                checked: commit,
                reviewed: commit,
                ...(stage === 'publication' ? { published: commit } : {}),
                checks: { format: true, lint: true, tests: true, coverage: true, crap: true },
              }),
            },
          ],
        });
        await writeFile(
          join(f.host.directory, 'resource.json'),
          JSON.stringify({
            threadId: request.threadId,
            title: `Factory ${intent.id}`,
            projectId: 'project-id',
            ...f.host.mcp,
            providerInstanceId: 'codex',
            model: 'gpt-6.1-sol',
            branch,
            worktreePath: owning,
            status: 'completed',
            latestRunId: runId,
            runCount: index,
            pendingRequestCount: 0,
            pullRequests: [{ url: start.url }],
          })
        );
        const evidence = await Effect.runPromise(execution.inspectStage(intent, request));
        if (!evidence?.accepted) throw new Error('Missing actual clean T3 receipt');
        return { request, evidence };
      };
      const reviewed = await authority('review');
      const retryInterruptedPublication = async (phase: string) => {
        // The interruption and later publication checks exercise the native CLI.
        t3ReadConfigs.clear();
        const resourcePath = join(f.host.directory, 'resource.json');
        const savedResource = await readFile(resourcePath, 'utf8');
        const savedConfig = JSON.parse(await readFile(f.host.configFile, 'utf8'));
        const publication = (await authority('publication')).request;
        const resource = JSON.parse(await readFile(resourcePath, 'utf8'));
        resource.status = 'interrupted';
        resource.latestRunId = `interrupted-publication-${phase}`;
        await writeFile(resourcePath, JSON.stringify(resource));
        await f.host.save({
          ...JSON.parse(await readFile(f.host.configFile, 'utf8')),
          messages: [],
        });
        const store = fileStore(join(f.host.directory, `publication-retry-${phase}`));
        await Effect.runPromise(store.reserve(intent));
        // Seed the retained earlier stages through the public durable store.
        // The current review and terminal publication use actual T3 inspection.
        const stages = [
          'implementation',
          'review',
          'publication',
          'ci',
          'babysitting',
          'review',
        ] as const;
        for (const [index, stage] of stages.entries())
          await Effect.runPromise(
            store.saveStage({
              ...reviewed.request,
              index,
              stage,
              ordinal: index < 3 ? index + 1 : index,
            })
          );
        await Effect.runPromise(store.saveStage(publication));
        await Effect.runPromise(store.claimStage(publication.index));
        const runtime = ManagedRuntime.make(
          JobLive.pipe(
            Layer.provide(
              Layer.mergeAll(
                Layer.succeed(JobStore, store),
                Layer.succeed(AgentReconciliationPolicy, { limit: 0 }),
                Layer.succeed(Issues, f.reopen()),
                Layer.succeed(Execution, execution),
                Layer.succeed(Time, { now: () => Effect.succeed(0) })
              )
            )
          )
        );
        try {
          const job = await runtime.runPromise(Job);
          const evidence = await Effect.runPromise(execution.inspectStage(intent, publication));
          if (!evidence) throw new Error('Missing terminal publication evidence');
          const retryPort = f.reopen().claimPublicationRetry;
          if (!retryPort) throw new Error('Missing publication retry port');
          for (const request of [
            { ...publication, stage: 'babysitting' as const },
            { ...publication, threadId: 'other-owner' },
            { ...publication, index: reviewed.request.index },
            { ...publication, commit: h1 },
            { ...publication, comparison: undefined },
            {
              ...publication,
              comparison: { ...required(publication.comparison), previousHead: start.commit },
            },
            {
              ...publication,
              comparison: { ...required(publication.comparison), base: f.host.base },
            },
            {
              ...publication,
              comparison: { ...required(publication.comparison), prBase: 'other' },
            },
          ])
            expect(await Effect.runPromise(retryPort(intent, request, evidence))).toBe(false);
          for (const invalid of [
            { ...evidence, accepted: true },
            { ...evidence, worktreeClean: false },
            { ...evidence, commit: h1 },
            { ...evidence, stageIndex: publication.index + 1 },
          ])
            expect(await Effect.runPromise(retryPort(intent, publication, invalid))).toBe(false);
          await writeFile(join(owning, 'uncommitted-retry.txt'), 'keep this work pending');
          expect(await runtime.runPromise(job.status())).toMatchObject({ resume: undefined });
          await unlink(join(owning, 'uncommitted-retry.txt'));
          const currentConfig = JSON.parse(await readFile(f.host.configFile, 'utf8'));
          await f.host.save({ ...currentConfig, joinWriter: true, joinWriterBranch: branch });
          expect(await Effect.runPromise(retryPort(intent, publication, evidence))).toBe(false);
          await f.host.save(currentConfig);
          const before = await runtime.runPromise(job.status());
          if (before.kind !== 'job') throw new Error('Missing retained job');
          expect(before.resume).toMatchObject({
            index: publication.index,
            runId: resource.latestRunId,
          });
          if (!before.resume) throw new Error('Missing reviewed publication retry');
          const command = { jobId: intent.id, ...before.resume };
          const deliveries = () =>
            f.host
              .calls()
              .then((calls) =>
                calls.filter(
                  (call) =>
                    ['send', 't3_thread_send'].includes(call.args[1]) &&
                    !call.args.includes('--help')
                )
              );
          const calls = (await deliveries()).length;
          expect(await runtime.runPromise(job.resume(command))).toMatchObject({
            delivery: { stage: 'publication', ready: false },
          });
          expect(await deliveries()).toHaveLength(calls + 1);
          expect(await runtime.runPromise(job.resume(command))).toEqual({ kind: 'rejected' });
        } finally {
          await runtime.dispose();
          await f.host.save(savedConfig);
          await writeFile(resourcePath, savedResource);
        }
      };
      await writeFile(join(owning, 'dirty-proof.txt'), 'dirty');
      expect(
        (await Effect.runPromise(execution.inspectStage(intent, reviewed.request)))?.accepted
      ).not.toBe(true);
      await unlink(join(owning, 'dirty-proof.txt'));
      expect(
        await Effect.runPromise(
          required(f.reopen().repairReplay)(intent, h1, h2, {
            ...reviewed,
            evidence: { ...reviewed.evidence, stageIndex: reviewed.request.index + 1 },
          })
        )
      ).toBe(false);
      expect(
        await Effect.runPromise(
          required(f.reopen().repairReplay)(intent, h1, h2, {
            ...reviewed,
            evidence: { ...reviewed.evidence, commit: h1 },
          })
        )
      ).toBe(false);
      expect(
        await Effect.runPromise(
          required(f.reopen().repairReplay)(intent, h1, h2, {
            ...reviewed,
            evidence: { ...reviewed.evidence, accepted: false },
          })
        )
      ).toBe(false);
      expect(
        await Effect.runPromise(
          required(f.reopen().repairReplay)(intent, h1, h2, {
            ...reviewed,
            request: {
              ...reviewed.request,
              comparison: { ...required(reviewed.request.comparison), base: f.host.base },
            },
          })
        )
      ).toBe(false);
      const oldConfig = JSON.parse(await readFile(f.host.configFile, 'utf8'));
      await f.host.save({ ...oldConfig, joinWriter: true, joinWriterBranch: branch });
      expect(
        await Effect.runPromise(required(f.reopen().repairReplay)(intent, h1, h2, reviewed))
      ).toBe(false);
      await f.host.save(oldConfig);
      expect(
        await Effect.runPromise(
          required(f.reopen().repairReplay)(intent, h1, h2, {
            ...reviewed,
            evidence: { ...reviewed.evidence, ordinal: 1, runId: 'later-review-notification' },
          })
        )
      ).toBe(true);
      expect(
        await Effect.runPromise(
          required(f.reopen().repairReplay)(intent, h1, h2, await authority('review', h2, 1))
        )
      ).toBe(true);
      expect(
        await Effect.runPromise(required(f.reopen().repairReplay)(intent, h1, h2, reviewed))
      ).toBe(true);

      expect(f.git('ls-remote', '--heads', 'origin', `refs/heads/${branch}`).split(/\s/)[0]).toBe(
        h1
      );
      expect(await Effect.runPromise(f.reopen().pullRequest(intent))).toMatchObject({
        commit: h1,
        ready: false,
        maintenancePending: true,
        manualRecovery: false,
      });
      if (branch === 'C') await retryInterruptedPublication('before-push');
      expect(
        await Effect.runPromise(
          required(f.reopen().repairReplay)(intent, h2, h2, await authority('publication'))
        )
      ).toBe(false);
      f.git(
        'push',
        `--force-with-lease=refs/heads/${branch}:${h1}`,
        'origin',
        `${h2}:refs/heads/${branch}`
      );
      await changeCI('FAILURE');
      expect(await Effect.runPromise(f.reopen().pullRequest(intent))).toMatchObject({
        commit: h2,
        ready: false,
        maintenancePending: true,
        manualRecovery: false,
      });
      if (branch === 'B') await retryInterruptedPublication('after-push');
      const published = await authority('publication');
      expect(
        await Effect.runPromise(
          required(f.reopen().repairReplay)(intent, h2, h2, {
            ...published,
            request: {
              ...published.request,
              comparison: undefined,
            },
          })
        )
      ).toBe(false);
      expect(
        await Effect.runPromise(
          required(f.reopen().repairReplay)(intent, h2, h2, {
            ...published,
            request: {
              ...published.request,
              comparison: { ...required(published.request.comparison), previousHead: start.commit },
            },
          })
        )
      ).toBe(false);
      expect(
        await Effect.runPromise(
          required(f.reopen().repairReplay)(intent, h2, h2, {
            ...published,
            evidence: { ...published.evidence, linked: [] },
          })
        )
      ).toBe(false);
      expect(
        await Effect.runPromise(
          required(f.reopen().repairReplay)(intent, h2, h2, await authority('publication'))
        )
      ).toBe(true);
      expect(await Effect.runPromise(f.reopen().pullRequest(intent))).toMatchObject({
        commit: h2,
        ready: false,
        manualRecovery: false,
      });
      expect(await Effect.runPromise(required(f.reopen().repairReplay)(intent, h2))).toBe(true);
      await changeCI('SUCCESS');
      expect(await Effect.runPromise(required(f.reopen().repairReplay)(intent, h2, h2))).toBe(true);
      await Effect.runPromise(required(f.reopen().reconcile)());
      expect(await Effect.runPromise(f.reopen().pullRequest(intent))).toMatchObject({
        commit: h2,
        ready: true,
        reviewedCommit: branch === 'C' ? f.c : f.b,
      });
      expect(
        await Effect.runPromise(
          required(f.reopen().repairReplay)(intent, h2, h2, await authority('publication'))
        )
      ).toBe(true);
      const assertions: import('../src/adapters/github/index.js').VerifiedPrerequisite[] =
        f.config.prerequisites.slice(0, 1);
      for (const [issue, name] of [
        [2, 'B'],
        [3, 'D'],
        [4, 'C'],
      ] as const) {
        const observed = await Effect.runPromise(
          f.reopen().pullRequest({ ...intent, issue, branch: name })
        );
        if (observed.kind !== 'found' || !observed.ready || !observed.parent)
          throw new Error('Missing verified current publication');
        assertions.push({
          issue,
          pr: 100 + issue,
          commit: observed.commit,
          reviewedCommit: observed.reviewedCommit,
          parent: observed.parent,
          prBase: observed.base,
        });
      }
      const ready = await Effect.runPromise(
        githubIssues({ ...f.config, prerequisites: assertions }).inspect(5)
      );
      expect(ready.blockersReady).toBe(true);
      const tip = ready.prerequisite?.base;
      if (!tip) throw new Error('Missing descendants');
      expect(f.git('show', `${tip}:review.txt`)).toBe('authorized correction');
      expect(f.git('merge-base', '--is-ancestor', h2, tip)).toBe('');
      expect(f.git('rev-list', '--merges', `${f.host.base}..${tip}`)).toBe('');
      if (branch === 'B') expect(f.git('log', '--format=%s', `${h2}..${tip}`)).toBe('C\nD');
      await writeFile(join(f.host.repository, 'external.txt'), 'unreviewed');
      f.git('add', '.');
      f.git('commit', '-m', 'external');
      const unknown = f.git('rev-parse', 'HEAD');
      f.git(
        'push',
        `--force-with-lease=refs/heads/${branch}:${h2}`,
        'origin',
        `${unknown}:refs/heads/${branch}`
      );
      execFileSync('git', ['-C', owning, 'reset', '--hard', unknown]);
      expect(
        await Effect.runPromise(
          required(f.reopen().repairReplay)(
            intent,
            unknown,
            unknown,
            await authority('publication', unknown)
          )
        )
      ).toBe(false);
      expect(await Effect.runPromise(f.reopen().pullRequest(intent))).toMatchObject({
        ready: false,
        manualRecovery: true,
      });
    } finally {
      await f.close();
    }
  }
);

it(
  'finishes scheduler admission when an admitted repair waits for COMPLEX descendant review',
  serviceCompositionTests,
  async () => {
    const f = await landedFixture({
      conflict: true,
      restack: { outcome: 'COMPLEX', review: true },
    });
    const parentConfig = join(f.host.directory, 'parent-protocol.json');
    const parentBinary = join(f.host.directory, 'parent-t3');
    reuseGitAncestry(
      f.host.repository,
      inProcessT3Reads(
        f.host.repository,
        new Map([
          [f.host.binary, f.host.configFile],
          [parentBinary, parentConfig],
        ])
      )
    );
    let jobRuntime:
      | ManagedRuntime.ManagedRuntime<Job, import('../src/capabilities/job/index.js').Unavailable>
      | undefined;
    let schedulerRuntime: ManagedRuntime.ManagedRuntime<Scheduler, never> | undefined;
    try {
      for (let i = 0; i < 3; i++) await Effect.runPromise(required(f.issues.reconcile)());
      const intent = {
        id: 'B-capacity',
        issue: 2,
        issueUrl: 'https://github.com/rafaeltab/wallpaperdb/issues/2',
        base: f.host.base,
        branch: 'B',
        context: '',
        createdAt: 0,
        expectedStage: 'implementation' as const,
      };
      const pr = await Effect.runPromise(f.issues.pullRequest(intent));
      if (pr.kind !== 'found' || !pr.parent || !pr.base) throw new Error('Missing verified B');
      expect(await Effect.runPromise(required(f.issues.repairReplay)(intent, pr.commit))).toBe(
        true
      );
      f.git('switch', '--detach', pr.commit);
      await writeFile(join(f.host.repository, 'shared.txt'), 'B repaired behavior');
      f.git('add', '.');
      f.git('commit', '-m', 'repair B with descendant conflict');
      const repaired = f.git('rev-parse', 'HEAD');
      f.git(
        'push',
        `--force-with-lease=refs/heads/B:${pr.commit}`,
        'origin',
        `${repaired}:refs/heads/B`
      );
      const owning = join(f.host.directory, 'B-capacity-owner');
      f.git('worktree', 'add', owning, 'B');
      execFileSync('git', ['-C', owning, 'reset', '--hard', repaired]);
      const config = JSON.parse(await readFile(f.host.configFile, 'utf8'));
      await f.host.save({
        ...config,
        joinWriter: false,
        restack: { outcome: 'COMPLEX', review: true, question: 'Wait' },
        messages: [
          { role: 'user', text: `Factory instruction ${intent.id}:4.` },
          {
            role: 'assistant',
            runId: 'repair-run',
            text: JSON.stringify({
              jobId: intent.id,
              base: pr.parent,
              version: 1,
              kind: 'state',
              implemented: String(intent.issue),
              checked: repaired,
              reviewed: repaired,
              published: repaired,
              checks: { format: true, lint: true, tests: true, coverage: true, crap: true },
            }),
          },
        ],
      });
      await writeFile(
        join(f.host.directory, 'resource.json'),
        JSON.stringify({
          threadId: 'B-capacity-owner',
          title: `Factory ${intent.id}`,
          projectId: 'project-id',
          providerInstanceId: 'codex',
          model: 'gpt-6.1-sol',
          branch: 'B',
          worktreePath: owning,
          status: 'completed',
          latestRunId: 'repair-run',
          runCount: 5,
          pendingRequestCount: 0,
          pullRequests: [{ url: pr.url }],
        })
      );
      const parentProtocol = {
        ...JSON.parse(await readFile(f.host.configFile, 'utf8')),
        restack: undefined,
      };
      await writeFile(parentConfig, JSON.stringify(parentProtocol));
      const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
      await writeFile(
        parentBinary,
        `#!/bin/sh
export FACTORY_FIXTURE=${quote(parentConfig)}
exec ${quote(f.host.binary)} "$@"
`,
        { mode: 0o700 }
      );
      const execution = t3Execution({
        ...f.host.mcp,
        project: f.host.repository,
        projectId: 'project-id',
        binary: parentBinary,
      });
      const request: import('../src/capabilities/job/index.js').StageRequest = {
        stage: 'babysitting',
        index: 4,
        ordinal: 5,
        threadId: 'B-capacity-owner',
        previousRunId: 'ci-run',
        commit: pr.commit,
        comparison: { base: pr.parent, prBase: pr.base, previousHead: pr.commit },
      };
      expect(await Effect.runPromise(execution.inspectStage(intent, request))).toMatchObject({
        accepted: true,
        commit: repaired,
      });
      const jobStore = fileStore(join(f.host.directory, 'B-capacity-state'));
      await Effect.runPromise(jobStore.reserve(intent));
      const names = ['implementation', 'review', 'publication', 'ci', 'babysitting'] as const;
      for (let index = 0; index < names.length; index++)
        await Effect.runPromise(
          jobStore.saveStage(index === 4 ? request : { ...request, stage: names[index], index })
        );
      await Effect.runPromise(jobStore.claimStage(4));
      let observedJob: import('../src/capabilities/job/index.js').Job;
      let admissionPolicy: import('../src/capabilities/job/index.js').RecoveryAdmission = () =>
        Effect.succeed(false);
      let depth = 0;
      let maximumDepth = 0;
      const issues = githubIssues(
        {
          ...f.config,
          admitRecovery: (issue) => admissionPolicy(issue),
          readyPrerequisites: () => observedJob.status().pipe(Effect.as([])),
        },
        f.readGitHub
      );
      jobRuntime = ManagedRuntime.make(
        JobLive.pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.succeed(ContinuationAdmission, {
                authorize: (issue, receipt) => admissionPolicy(issue, receipt),
              }),
              Layer.succeed(JobStore, jobStore),
              Layer.succeed(Issues, issues),
              Layer.succeed(Execution, execution),
              Layer.succeed(Time, { now: () => Effect.succeed(100) })
            )
          )
        )
      );
      const parent = await jobRuntime.runPromise(Job);
      observedJob = {
        ...parent,
        status: () =>
          Effect.gen(function* () {
            depth++;
            maximumDepth = Math.max(maximumDepth, depth);
            expect(depth).toBeLessThan(3);
            return yield* parent.status();
          }).pipe(
            Effect.ensuring(
              Effect.sync(() => {
                depth--;
              })
            )
          ),
      };
      let unrelated: Status = {
        kind: 'job',
        intent: { ...intent, id: 'unrelated', issue: 99, branch: 'unrelated' },
        execution: { kind: 'absent' },
        elapsedMs: 0,
      };
      const unrelatedJob: import('../src/capabilities/job/index.js').Job = {
        retry: () => Effect.die('Unexpected fresh retry in this fixture'),
        readPublication: () => Effect.succeed(undefined),
        status: () => Effect.succeed(unrelated),
        start: () => Effect.die('Retained unrelated work must not launch again'),
        resume: () => Effect.succeed({ kind: 'rejected' as const }),
        cancel: () => Effect.succeed({ kind: 'rejected' as const }),
      };
      const schedule = controlledScheduleStore();
      const admission = { issue: 2, base: intent.base, context: '' };
      await Effect.runPromise(
        schedule.save({
          revision: 0,
          concurrency: -1,
          allowance: 1,
          paused: true,
          admissions: [admission],
        })
      );
      schedulerRuntime = ManagedRuntime.make(
        SchedulerLive.pipe(
          Layer.provide(controlledPlanningSafetyLayer),
          Layer.provide(Layer.succeed(Time, { now: () => Effect.succeed(0) })),
          Layer.provide(
            Layer.mergeAll(
              Layer.succeed(ScheduleStore, schedule),
              Layer.succeed(JobPool, {
                job: (number) => Effect.succeed(number === 99 ? unrelatedJob : observedJob),
              }),
              Layer.succeed(Issues, issues),
              Layer.succeed(Plan, {
                verification: () => Effect.succeed(null),
                preview: () => Effect.die('Paused scheduler must not plan'),
              }),
              Layer.succeed(PlanningSource, {
                verify: () => Effect.succeed(undefined),
                read: () => Effect.die('Paused scheduler must not discover'),
              })
            )
          )
        )
      );
      const scheduler = await schedulerRuntime.runPromise(Scheduler);
      admissionPolicy = scheduler.authorizeRecovery;
      await schedulerRuntime.runPromise(scheduler.tick(f.host.base));
      const path = join(f.host.directory, 'restacker.json');
      const saved = JSON.parse(await readFile(path, 'utf8'));
      expect(saved.thread.pendingRequestCount).toBe(1);
      saved.thread.status = 'completed';
      saved.thread.pendingRequestCount = 0;
      saved.messages = [
        { role: 'user', text: `Factory instruction ${saved.operation}:resolve.` },
        { role: 'assistant', text: '<RESTACK>COMPLEX</RESTACK>' },
        {
          role: 'assistant',
          runId: 'resolve-run',
          text: JSON.stringify({
            version: 1,
            kind: 'state',
            jobId: saved.operation,
            implemented: saved.implemented,
            base: saved.onto,
            checked: saved.head,
            checks: { format: true, lint: true, tests: true, coverage: true, crap: true },
          }),
        },
      ];
      await writeFile(path, JSON.stringify(saved));
      const retained = await Effect.runPromise(schedule.read());
      const unrelatedAdmission = { issue: 99, base: intent.base, context: '' };
      await Effect.runPromise(
        schedule.save({
          ...retained,
          revision: retained.revision + 1,
          concurrency: 1,
          allowance: 2,
          admissions: [admission, unrelatedAdmission],
        })
      );
      await schedulerRuntime.runPromise(scheduler.status());
      expect(
        (await f.host.calls()).filter(
          (call) =>
            ['send', 't3_thread_send'].includes(call.args[1]) &&
            call.args[3]?.includes(saved.operation)
        )
      ).toHaveLength(0);
      expect(await Effect.runPromise(required(issues.recoveries)())).toContainEqual(
        expect.objectContaining({ issue: 4, active: false })
      );
      if (unrelated.kind !== 'job') throw new Error('Missing unrelated job');
      unrelated = {
        ...unrelated,
        delivery: { stage: 'publication', commit: intent.base, ready: true, landed: false },
      };
      await schedulerRuntime.runPromise(scheduler.status());
      const sends = (await f.host.calls()).filter(
        (call) =>
          ['send', 't3_thread_send'].includes(call.args[1]) &&
          call.args[2] === saved.thread.threadId &&
          call.args[3]?.includes(saved.operation)
      );
      expect(sends).toHaveLength(1);
      expect(maximumDepth).toBeLessThan(3);
      expect((await Effect.runPromise(schedule.read())).admissions).toEqual([
        admission,
        unrelatedAdmission,
      ]);
      expect(await Effect.runPromise(jobStore.readStage(4))).toEqual(request);
      expect(await Effect.runPromise(jobStore.readStage(5))).toBeNull();
    } finally {
      await schedulerRuntime?.dispose();
      await jobRuntime?.dispose();
      await f.close();
    }
  }
);

function required<T>(value: T): NonNullable<T> {
  if (value === null || value === undefined) throw new Error('Expected a required test value');
  return value;
}

it(
  'retains actual restack processing starts across observation and adapter replacement',
  serviceCompositionTests,
  async () => {
    const f = await fixture({ ciFails: true });
    try {
      const began = Date.now();
      await Effect.runPromise(f.issues.prepare?.(5) ?? Effect.void);
      const current = await Effect.runPromise(f.issues.restackActivities?.() ?? Effect.succeed([]));
      const processing = current.filter((item) => item.active && item.phase === 'verifying');
      expect(processing.length).toBeGreaterThan(0);
      for (const item of processing) {
        expect(item.startedAt).toBeGreaterThanOrEqual(began);
        expect(item.startedAt).toBeLessThanOrEqual(Date.now());
      }
      const reopened = f.reopen();
      const again = await Effect.runPromise(reopened.restackActivities?.() ?? Effect.succeed([]));
      expect(again.filter((item) => item.active)).toEqual(current.filter((item) => item.active));
      process.stdout.write(`Retained managed restacks: ${JSON.stringify(processing)}\n`);
    } finally {
      await f.close();
    }
  }
);

it(
  'excludes replay review queued for capacity without changing its retained processing start',
  serviceCompositionTests,
  async () => {
    const f = await fixture({ ciFails: true, automaticReview: false });
    try {
      await Effect.runPromise(f.issues.prepare?.(5, () => Effect.succeed(false)) ?? Effect.void);
      const queued = await Effect.runPromise(f.issues.restackActivities?.() ?? Effect.succeed([]));
      expect(queued).toContainEqual(
        expect.objectContaining({ phase: 'waiting-capacity', active: false })
      );
      expect(queued.filter((item) => item.active)).toEqual([]);
      const startedAt = queued[0]?.startedAt;
      await Effect.runPromise(f.issues.prepare?.(5, () => Effect.succeed(true)) ?? Effect.void);
      const later = await Effect.runPromise(f.issues.restackActivities?.() ?? Effect.succeed([]));
      expect(later.find((item) => item.issue === queued[0]?.issue)?.startedAt).toBe(startedAt);
      expect(later.some((item) => item.active)).toBe(true);
      await Effect.runPromise(f.issues.prepare?.(5, () => Effect.succeed(false)) ?? Effect.void);
      const requeued = await Effect.runPromise(
        f.issues.restackActivities?.() ?? Effect.succeed([])
      );
      expect(requeued.filter((item) => item.active)).toEqual([]);
      expect(requeued[0]?.startedAt).toBe(startedAt);
    } finally {
      await f.close();
    }
  }
);

it(
  'keeps completed restack reporting retired while an owning CI repair is only reserved',
  serviceCompositionTests,
  async () => {
    const f = await fixture();
    try {
      await Effect.runPromise(required(f.issues.prepare)(5));
      expect(await Effect.runPromise(required(f.issues.restackActivities)())).toEqual([]);
      const path = join(f.host.directory, 'join-live.json');
      const live = JSON.parse(await readFile(path, 'utf8'));
      await writeFile(path, JSON.stringify({ ...live, newCI: 'FAILURE' }));
      const intent = {
        id: 'C-reporting',
        issue: 4,
        issueUrl: 'https://github.com/rafaeltab/wallpaperdb/issues/4',
        base: f.host.base,
        branch: 'C',
        context: '',
        createdAt: 0,
        expectedStage: 'implementation' as const,
      };
      const current = await Effect.runPromise(f.issues.pullRequest(intent));
      if (current.kind !== 'found') throw new Error('Missing completed replay PR');
      expect(await Effect.runPromise(required(f.issues.repairReplay)(intent, current.commit))).toBe(
        true
      );
      expect(await Effect.runPromise(required(f.issues.restackActivities)())).toEqual([]);
      expect(await Effect.runPromise(required(f.reopen().restackActivities)())).toEqual([]);
    } finally {
      await f.close();
    }
  }
);

it(
  'starts successor restack timing independently of the completed generation',
  serviceCompositionTests,
  async () => {
    const f = await fixture();
    try {
      await Effect.runPromise(required(f.issues.prepare)(5));
      expect(await Effect.runPromise(required(f.issues.restackActivities)())).toEqual([]);
      const path = join(f.host.directory, 'join-live.json');
      const live = JSON.parse(await readFile(path, 'utf8'));
      await writeFile(path, JSON.stringify({ ...live, newCI: 'FAILURE' }));
      const intent = {
        id: 'C-generation',
        issue: 4,
        issueUrl: 'https://github.com/rafaeltab/wallpaperdb/issues/4',
        base: f.host.base,
        branch: 'C',
        context: '',
        createdAt: 0,
        expectedStage: 'implementation' as const,
      };
      const current = await Effect.runPromise(f.issues.pullRequest(intent));
      if (current.kind !== 'found') throw new Error('Missing replay');
      expect(await Effect.runPromise(required(f.issues.repairReplay)(intent, current.commit))).toBe(
        true
      );
      const began = Date.now();
      f.git('switch', '--detach', current.commit);
      await writeFile(join(f.host.repository, 'generation.txt'), 'CI repair');
      f.git('add', '.');
      f.git('commit', '-m', 'repair C');
      const repaired = f.git('rev-parse', 'HEAD');
      f.git(
        'push',
        `--force-with-lease=refs/heads/C:${current.commit}`,
        'origin',
        `${repaired}:refs/heads/C`
      );
      await writeFile(path, JSON.stringify({ ...live, newCI: 'SUCCESS' }));
      expect(
        await Effect.runPromise(required(f.issues.repairReplay)(intent, current.commit, repaired))
      ).toBe(true);
      await writeFile(path, JSON.stringify({ ...live, newCI: 'FAILURE' }));
      await Effect.runPromise(required(f.issues.reconcile)());
      const active = (await Effect.runPromise(required(f.issues.restackActivities)())).filter(
        (item) => item.active
      );
      expect(active).toHaveLength(1);
      expect(active[0].startedAt).toBeGreaterThanOrEqual(began);
      expect(
        (await Effect.runPromise(required(f.reopen().restackActivities)())).filter(
          (item) => item.active
        )
      ).toEqual(active);
    } finally {
      await f.close();
    }
  }
);
