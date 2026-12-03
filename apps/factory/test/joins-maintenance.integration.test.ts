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
import { githubIssues, githubRequests } from '../src/adapters/github/index.js';
import { startFactory } from '../src/composition/index.js';
import { reuseGitAncestry } from './fixtures/git-ancestry.js';
import { joinFixture } from './fixtures/join.js';
import { inProcessT3Reads } from './fixtures/in-process-t3.js';
import { reuseLooseRemoteHeads } from './fixtures/loose-remote-heads.js';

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
async function landedFixture(options: Parameters<typeof fixture>[0] = {}) {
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
it('defers retained maintenance on the destination of a composed managed checkpoint', async () => {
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
                args[2] === '104' &&
                args[args.indexOf('--json') + 1]?.split(',').includes('baseRefOid')
            )
        ).toBe(true);
      },
      { timeout: 15000, interval: 30 }
    );
    // The existing cycle lock waits for maintenance to finish before refusing the closed issue.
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
});

it('maintains issue-only descendants through the shared budget after landing without replaying A', async () => {
  const f = await landedFixture();
  const { host, git, merged } = f;
  const stop = new AbortController();
  let quotaTime = Date.now();
  const pacingDelays: number[] = [];
  const read = githubRequests({
    project: host.repository,
    directory: host.directory,
    signal: stop.signal,
    clock: {
      now: () => quotaTime,
      wait: async (delay, signal) => {
        signal.throwIfAborted();
        pacingDelays.push(delay);
        quotaTime += delay;
      },
    },
  });
  const issues = githubIssues({ ...f.config, read });
  try {
    reuseGitAncestry(host.repository);
    if (!issues.reconcile) throw new Error('Missing reconciliation');
    await Effect.runPromise(issues.reconcile());
    const head = git('ls-remote', '--heads', 'origin', 'refs/heads/C').split(/\s/)[0];
    expect(git('log', '--format=%s', `${merged}..${head}`)).toBe('C\nD\nB');
    expect(git('ls-tree', '--name-only', head)).toBe('A.txt\nB.txt\nC.txt\nD.txt\nunrelated.txt');
    expect(git('rev-list', '--merges', `${host.base}..${head}`)).toBe('');
    expect(git('rev-parse', 'A')).toBe(f.a);
    const live = JSON.parse(await readFile(join(host.directory, 'join-live.json'), 'utf8'));
    expect(live.prs['102'].base).toBe('main');
    expect(live.prs['103'].base).toBe('B');
    expect(live.prs['104'].base).toBe('D');
    expect(live.members).toEqual(
      [102, 103, 104].map((number) => `https://github.com/rafaeltab/wallpaperdb/pull/${number}`)
    );
    const reopened = githubIssues({ ...f.config, read });
    if (!reopened.reconcile) throw new Error('Missing reconciliation');
    await Effect.runPromise(reopened.reconcile());
    expect(git('ls-remote', '--heads', 'origin', 'refs/heads/C').split(/\s/)[0]).toBe(head);
    expect(pacingDelays).toContain(1000);
    console.log(
      JSON.stringify({
        provenance:
          'Production Issues reconciliation, real isolated Git/worktrees/bare remote and durable operation files. Controlled authenticated GitHub/T3/CI protocols; acceptance and original reviews are operator assertions. No live model or real repository writes.',
        landed: merged,
        downstream: head,
        history: git('log', '--format=%s', `${merged}..${head}`),
        prBases: ['main', 'B', 'D'],
        nativeMembers: [102, 103, 104],
      })
    );
  } finally {
    stop.abort();
    await f.close();
  }
});
it.each(['closed', 'divergent'] as const)(
  'preserves a %s descendant and reports manual recovery after landing',
  async (kind) => {
    const f = await landedFixture();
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
      expect(
        (await f.host.calls()).filter((call) => call.args[0] === 'pr' && call.args[1] === 'edit')
      ).toHaveLength(0);
    } finally {
      await f.close();
    }
  }
);
it.each(['CI', 'writer'] as const)(
  'keeps landing maintenance incomplete while %s is pending',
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

it('reserves the released recovery slot before a COMPLEX review send alongside unrelated work', async () => {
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
});

it('removes every already-landed layer when several rebase merges precede observation', async () => {
  const f = await landedFixture();
  try {
    f.git('switch', 'main');
    f.git('cherry-pick', f.b);
    const mergedB = f.git('rev-parse', 'HEAD');
    f.git('push', 'origin', 'main');
    f.git('switch', '--detach', f.host.base);
    Object.assign(f.joinState.prs[102], { base: 'main', state: 'MERGED' });
    await saveLanding(f, {
      join: f.joinState,
      landing: { merge: f.merged, head: f.a, merges: { 102: { merge: mergedB, head: f.b } } },
    });
    if (!f.issues.reconcile) throw new Error('Missing reconciliation');
    await Effect.runPromise(f.issues.reconcile());
    const head = f.git('ls-remote', '--heads', 'origin', 'refs/heads/C').split(/\s/)[0];
    expect(f.git('log', '--format=%s', `${mergedB}..${head}`)).toBe('C\nD');
    const live = JSON.parse(await readFile(join(f.host.directory, 'join-live.json'), 'utf8'));
    expect(live.members).toEqual(
      [103, 104].map((number) => `https://github.com/rafaeltab/wallpaperdb/pull/${number}`)
    );
    expect(live.prs[103].base).toBe('main');
  } finally {
    await f.close();
  }
});
it('retargets the final PR to default with its pinned boundary and dissolves its native stack', async () => {
  const f = await landedFixture({ cCommits: 2 });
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
});
it('keeps missing closing-link automation pending after retargeting to default', async () => {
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
});
it.each([false, true])(
  'reconciles a lost retarget response with pending CI %s',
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

it('keeps retained maintenance on the latest published target after repeated retargets', async () => {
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
    await expect(readdir(join(directory, 'manual'))).rejects.toMatchObject({ code: 'ENOENT' });
  } finally {
    await f.close();
  }
});
it.each([false, true])(
  'retains issue boundaries and original review through successive default landings with pending CI %s',
  async (pendingCI) => {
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
    try {
      reuseGitAncestry(f.host.repository);
      if (!f.issues.reconcile) throw new Error('Missing reconciliation');
      const owning = join(f.host.directory, 'owning-C-successive');
      if (!pendingCI) f.git('worktree', 'add', owning, 'C');
      await Effect.runPromise(f.issues.reconcile());
      const assertions: import('../src/adapters/github/index.js').VerifiedPrerequisite[] =
        f.config.prerequisites.slice(0, 1);
      for (const command of [
        intent(2, 'B', f.a, 'A'),
        intent(3, 'D', f.b, 'B'),
        intent(4, 'C', f.a, 'A'),
      ]) {
        const observed = await Effect.runPromise(f.issues.pullRequest(command));
        if (observed.kind !== 'found' || !observed.parent)
          throw new Error('Missing replay association');
        assertions.push({
          issue: command.issue,
          pr: command.issue + 100,
          commit: observed.commit,
          parent: observed.parent,
          reviewedCommit: observed.reviewedCommit,
          prBase: observed.base,
          branch: command.branch,
        });
      }
      const b = assertions.find((item) => item.issue === 2);
      if (!b) throw new Error('Missing B');
      f.git('switch', 'main');
      await writeFile(join(f.host.repository, 'next.txt'), 'next default advance');
      f.git('add', '.');
      f.git('commit', '-m', 'next');
      f.git('cherry-pick', b.commit);
      const mergedB = f.git('rev-parse', 'HEAD');
      f.git('push', 'origin', 'main');
      f.git('switch', '--detach', f.host.base);
      const live = JSON.parse(await readFile(join(f.host.directory, 'join-live.json'), 'utf8'));
      Object.assign(live.prs[102], { base: 'main', state: 'MERGED' });
      live.prs[103].base = 'main';
      if (pendingCI) live.newCI = 'FAILURE';
      await writeFile(join(f.host.directory, 'join-live.json'), JSON.stringify(live));
      await saveLanding(f, {
        join: live,
        landing: {
          merge: f.merged,
          head: f.a,
          merges: { 102: { merge: mergedB, head: b.commit } },
        },
      });
      const current = githubIssues({ ...f.config, prerequisites: assertions }, f.readGitHub);
      if (!current.reconcile) throw new Error('Missing reconciliation');
      expect(await Effect.runPromise(current.recoveries?.() ?? Effect.succeed([]))).toEqual([]);
      expect(await Effect.runPromise(current.pullRequest(intent(3, 'D', f.b, 'B')))).toMatchObject({
        ready: false,
        maintenancePending: true,
        manualRecovery: false,
      });
      await Effect.runPromise(current.reconcile());
      if (pendingCI) {
        expect(
          await Effect.runPromise(current.pullRequest(intent(3, 'D', f.b, 'B')))
        ).toMatchObject({ ready: false, maintenancePending: true, manualRecovery: false });
        expect(await Effect.runPromise(current.recoveries?.() ?? Effect.succeed([]))).toEqual([]);
        const pending = JSON.parse(
          await readFile(join(f.host.directory, 'join-live.json'), 'utf8')
        );
        pending.newCI = 'SUCCESS';
        await writeFile(join(f.host.directory, 'join-live.json'), JSON.stringify(pending));
        await Effect.runPromise(current.reconcile());
      }
      const head = f.git('ls-remote', '--heads', 'origin', 'refs/heads/C').split(/\s/)[0];
      expect(f.git('log', '--format=%s', `${mergedB}..${head}`)).toBe('C\nD');
      if (!pendingCI) {
        const command = intent(4, 'C', f.a, 'A');
        const failed = JSON.parse(await readFile(join(f.host.directory, 'join-live.json'), 'utf8'));
        failed.newCI = 'FAILURE';
        await writeFile(join(f.host.directory, 'join-live.json'), JSON.stringify(failed));
        const observed = await Effect.runPromise(current.pullRequest(command));
        if (
          observed.kind !== 'found' ||
          !observed.parent ||
          !observed.base ||
          !observed.previousHead
        )
          throw new Error('Missing current comparison');
        expect(await Effect.runPromise(required(current.repairReplay)(command, head))).toBe(true);
        const execution = t3Execution({
          ...f.host.mcp,
          project: f.host.repository,
          projectId: 'project-id',
          binary: f.host.binary,
        });
        const store = fileStore(join(f.host.directory, 'successive-stage'));
        await Effect.runPromise(
          store.saveStage({
            index: 3,
            stage: 'babysitting',
            threadId: 'owner-C',
            commit: head,
            previousRunId: 'published',
            ordinal: 4,
            comparison: {
              base: observed.parent,
              prBase: observed.base,
              previousHead: observed.previousHead,
              owningHeads: observed.owningHeads,
            },
          })
        );
        const request = await Effect.runPromise(store.readStage(3));
        if (!request) throw new Error('Missing durable request');
        if (!request.comparison) throw new Error('Missing persisted comparison');
        await expect(
          Effect.runPromise(
            store.saveStage({
              ...request,
              index: 4,
              comparison: { ...request.comparison, owningHeads: ['not-a-sha'] },
            })
          )
        ).rejects.toMatchObject({ _tag: 'Unavailable' });
        expect(await Effect.runPromise(store.claimStage(3))).toBe(true);
        expect(await Effect.runPromise(store.claimStage(3))).toBe(false);
        const resource = {
          threadId: 'owner-C',
          title: 'Factory C',
          projectId: 'project-id',
          providerInstanceId: 'codex',
          model: 'gpt-6.1-sol',
          branch: 'C',
          worktreePath: owning,
          status: 'completed',
          latestRunId: 'published',
          runCount: 3,
          pendingRequestCount: 0,
        };
        const config = JSON.parse(await readFile(f.host.configFile, 'utf8'));
        await f.host.save({ ...config, joinWriter: false });
        const git = (...args: string[]) =>
          execFileSync('git', ['-C', owning, ...args], { encoding: 'utf8' }).trim();
        const prior = assertions.find((a) => a.issue === 4)?.commit;
        if (!prior) throw new Error('Missing earlier replay');
        for (const [candidate, allowed, dirty] of [
          [f.a, false, false],
          [f.c, false, true],
          [f.c, true, false],
          [prior, true, false],
        ] as const) {
          git('reset', '--hard', candidate);
          if (dirty) await writeFile(join(owning, 'dirty.txt'), 'dirty');
          await writeFile(join(f.host.directory, 'resource.json'), JSON.stringify(resource));
          if (allowed) {
            expect(await Effect.runPromise(execution.observe(command, request))).toMatchObject({
              kind: 'found',
            });
            if (candidate === prior)
              expect(await Effect.runPromise(execution.observe(command))).toMatchObject({
                kind: 'found',
              });
            await Effect.runPromise(execution.sendStage(command, request));
            expect(
              (await Effect.runPromise(execution.inspectStage(command, request)))?.accepted
            ).not.toBe(true);
          } else
            await expect(
              Effect.runPromise(execution.sendStage(command, request))
            ).rejects.toMatchObject({ _tag: 'Unavailable' });
          if (dirty) await unlink(join(owning, 'dirty.txt'));
        }
        expect(
          (await f.host.calls()).filter(
            (c) => ['send', 't3_thread_send'].includes(c.args[1]) && !c.args.includes('--help')
          )
        ).toHaveLength(2);
      }

      expect(await Effect.runPromise(current.pullRequest(intent(2, 'B', f.a, 'A')))).toMatchObject({
        landed: true,
        reviewedCommit: f.b,
        commit: b.commit,
      });
    } finally {
      await f.close();
    }
  }
);
it.each(['valid', 'conflicting', 'retired-target'] as const)(
  'retains equivalent same-head certificates after a fast-forward landing, case=%s',
  async (kind) => {
    const conflicting = kind === 'conflicting';
    const f = await landedFixture();
    const command = (issue: number, branch: string, base: string, prBase: string) => ({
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
    try {
      reuseGitAncestry(f.host.repository);
      if (!f.issues.reconcile) throw new Error('Missing reconciliation');
      await Effect.runPromise(f.issues.reconcile());
      const assertions: import('../src/adapters/github/index.js').VerifiedPrerequisite[] =
        f.config.prerequisites.slice(0, 1);
      for (const intent of [
        command(2, 'B', f.a, 'A'),
        command(3, 'D', f.b, 'B'),
        command(4, 'C', f.a, 'A'),
      ]) {
        const observed = await Effect.runPromise(f.issues.pullRequest(intent));
        if (observed.kind !== 'found' || !observed.parent)
          throw new Error('Missing initial replay');
        assertions.push({
          issue: intent.issue,
          pr: intent.issue + 100,
          commit: observed.commit,
          parent: observed.parent,
          reviewedCommit: observed.reviewedCommit,
          prBase: observed.base,
          branch: intent.branch,
        });
      }
      const b = assertions.find((item) => item.issue === 2);
      const c = assertions.find((item) => item.issue === 4);
      if (!b || !c) throw new Error('Missing replay assertions');
      f.git('switch', 'main');
      f.git('merge', '--ff-only', b.commit);
      f.git('push', 'origin', 'main');
      f.git('switch', '--detach', f.host.base);
      f.git('push', 'origin', '--delete', 'B');
      const path = join(f.host.directory, 'join-live.json');
      const live = JSON.parse(await readFile(path, 'utf8'));
      Object.assign(live.prs[102], { base: 'main', state: 'MERGED', head: b.commit });
      live.prs[103].base = 'main';
      await writeFile(path, JSON.stringify(live));
      await saveLanding(f, {
        join: live,
        landing: {
          merge: f.merged,
          head: f.a,
          merges: { 102: { merge: b.commit, head: b.commit } },
        },
      });
      const current = githubIssues({ ...f.config, prerequisites: assertions }, f.readGitHub);
      if (!current.reconcile) throw new Error('Missing current reconciliation');
      await Effect.runPromise(current.reconcile());
      if (kind === 'retired-target') {
        const d = assertions.find((item) => item.issue === 3);
        if (!d) throw new Error('Missing D replay');
        f.git('switch', 'main');
        f.git('merge', '--ff-only', d.commit);
        f.git('push', 'origin', 'main');
        f.git('switch', '--detach', f.host.base);
        f.git('push', 'origin', '--delete', 'D');
        const state = JSON.parse(await readFile(path, 'utf8'));
        Object.assign(state.prs[103], { base: 'main', state: 'MERGED', head: d.commit });
        state.prs[104].base = 'main';
        await writeFile(path, JSON.stringify(state));
        await saveLanding(f, {
          join: state,
          landing: {
            merge: f.merged,
            head: f.a,
            merges: {
              102: { merge: b.commit, head: b.commit },
              103: { merge: d.commit, head: d.commit },
            },
          },
        });
        await Effect.runPromise(current.reconcile());
      }
      if (conflicting) {
        const root = join(f.host.directory, 'joins');
        for (const key of await readdir(root)) {
          if (!/^[a-f0-9]{64}$/.test(key)) continue;
          const path = join(root, key, 'intent.json');
          const saved = JSON.parse(await readFile(path, 'utf8'));
          if (!saved.members.includes(102)) continue;
          const replay = saved.replay.find((item: { issue: number }) => item.issue === 4);
          replay.reviewedCommit = f.b;
          await writeFile(path, JSON.stringify(saved));
        }
      }
      const observed = await Effect.runPromise(current.pullRequest(command(4, 'C', f.a, 'A')));
      expect(observed).toMatchObject({ ready: !conflicting, commit: c.commit });
      if (!conflicting) expect(observed).toMatchObject({ reviewedCommit: f.c });
      const recoveries = await Effect.runPromise(required(current.recoveries)());
      if (conflicting)
        expect(recoveries).toContainEqual(
          expect.objectContaining({
            issue: 4,
            active: false,
            progress: 'Replay association is uncertain; manual recovery required',
          })
        );
      else
        expect(recoveries).not.toContainEqual(
          expect.objectContaining({
            issue: 4,
            progress: expect.stringContaining('manual recovery'),
          })
        );
      expect(f.git('ls-remote', '--heads', 'origin', 'refs/heads/C').split(/\s/)[0]).toBe(c.commit);
      const after = JSON.parse(await readFile(path, 'utf8'));
      expect(after.members).toEqual(
        [103, 104].map((number) => `https://github.com/rafaeltab/wallpaperdb/pull/${number}`)
      );
    } finally {
      await f.close();
    }
  }
);

it('surfaces a concurrent expected-head lease conflict during landing maintenance without overwriting the external tip', async () => {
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
      expect.objectContaining({ active: false, progress: expect.stringContaining('head-conflict') })
    );
  } finally {
    await f.close();
  }
});
it('bounds landing facts to the affected family despite retained unrelated landings', async () => {
  const f = await landedFixture();
  try {
    reuseGitAncestry(f.host.repository);
    const history = f.git('rev-parse', 'main^');
    f.git('branch', 'history', history);
    f.git('push', 'origin', 'history');
    const prerequisites = [...f.config.prerequisites];
    const prs = { ...f.joinState.prs };
    const merges: Record<number, { merge: string; head: string }> = {};
    for (let index = 0; index < 101; index++) {
      const issue = 200 + index;
      const pr = 100 + issue;
      prerequisites.push({ issue, pr, commit: history, parent: f.host.base });
      prs[pr] = { branch: 'history', base: 'main', state: 'MERGED', head: history };
      merges[pr] = { merge: history, head: history };
    }
    await saveLanding(f, {
      join: { ...f.joinState, prs },
      landing: { merge: f.merged, head: f.a, merges },
    });
    const config = { ...f.config, prerequisites };
    for (let i = 0; i < 2; i++) {
      const issues = githubIssues(config, f.readGitHub);
      await Effect.runPromise(required(issues.reconcile)());
      expect(
        await Effect.runPromise(
          issues.pullRequest({
            id: 'C-history',
            issue: 4,
            issueUrl: 'https://github.com/rafaeltab/wallpaperdb/issues/4',
            base: f.host.base,
            branch: 'C',
            context: '',
            createdAt: 0,
            expectedStage: 'implementation',
          })
        )
      ).toMatchObject({ ready: true, reviewedCommit: f.c });
    }
    const root = join(f.host.directory, 'joins');
    const key = (await readdir(root)).find((name) => /^[a-f0-9]{64}$/.test(name));
    if (!key) throw new Error('Missing maintenance boundary');
    const boundary = JSON.parse(await readFile(join(root, key, 'boundary.json'), 'utf8'));
    expect(boundary.pin).toBe(f.host.base);
    expect(boundary.landed.map((fact: { issue: number }) => fact.issue)).toEqual([1]);
    expect(f.git('ls-remote', '--heads', 'origin', 'refs/heads/history').split(/\s/)[0]).toBe(
      history
    );
  } finally {
    await f.close();
  }
});

it('parks an oversized affected family without blocking reconciliation of retained publications', async () => {
  const f = await landedFixture();
  try {
    const prerequisites: import('../src/adapters/github/index.js').VerifiedPrerequisite[] = [
      ...f.config.prerequisites,
    ];
    const prs: Record<string, { branch: string; base: string; state?: string }> = {
      ...f.joinState.prs,
    };
    const branches = Array.from({ length: 97 }, (_, index) => `extra-${index}`);
    const author = f.git('var', 'GIT_AUTHOR_IDENT');
    const committer = f.git('var', 'GIT_COMMITTER_IDENT');
    const data = (value: string) => `data ${Buffer.byteLength(value)}\n${value}\n`;
    // Build the linear branch chain from C in one Git call.
    const history = branches
      .map(
        (branch, index) =>
          `commit refs/heads/${branch}\nmark :${index + 1}\nauthor ${author}\ncommitter ${committer}\n` +
          data(`${branch}\n`) +
          `from ${index === 0 ? f.c : `:${index}`}\nM 100644 inline extra.txt\n` +
          data(String(index))
      )
      .join('');
    execFileSync('git', ['-C', f.host.repository, 'fast-import', '--quiet', '--done'], {
      input: `${history}done\n`,
    });
    const heads = f
      .git('rev-parse', ...branches.map((branch) => `refs/heads/${branch}`))
      .split('\n');
    let parent = f.c;
    let previousBranch = 'C';
    for (const [index, branch] of branches.entries()) {
      const head = required(heads[index]);
      prerequisites.push({ issue: 200 + index, pr: 300 + index, commit: head, parent });
      prs[String(300 + index)] = { branch, base: previousBranch };
      previousBranch = branch;
      parent = head;
    }
    f.git('push', 'origin', ...branches);
    f.git('switch', '--detach', f.host.base);
    await saveLanding(f, {
      join: { ...f.joinState, prs },
      landing: { merge: f.merged, head: f.a },
    });
    const config = { ...f.config, prerequisites };
    for (const issues of [githubIssues(config, f.readGitHub), githubIssues(config, f.readGitHub)]) {
      if (!issues.reconcile || !issues.recoveries) throw new Error('Missing reconciliation');
      await Effect.runPromise(issues.reconcile());
      expect(await Effect.runPromise(issues.recoveries())).toContainEqual(
        expect.objectContaining({
          active: false,
          progress: expect.stringContaining('100-layer maintenance limit'),
        })
      );
    }
    expect(f.git('ls-remote', '--heads', 'origin', 'refs/heads/C').split(/\s/)[0]).toBe(f.c);
    expect(f.git('ls-remote', '--heads', 'origin', 'refs/heads/extra-96').split(/\s/)[0]).toBe(
      parent
    );
    expect(
      (await f.host.calls()).filter((call) => call.args[0] === 'pr' && call.args[1] === 'edit')
    ).toHaveLength(0);
  } finally {
    await f.close();
  }
});
it.each(['closed', 'head', 'base', 'base-default', 'base-default-parents'] as const)(
  'surfaces post-maintenance %s changes while retaining healthy issue review associations',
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
it.each([false, true])(
  'preserves unpinned operator PR boundaries after landing with automatic retarget %s',
  async (retargeted) => {
    const f = await landedFixture();
    try {
      if (retargeted) {
        f.joinState.prs[102].base = 'main';
        f.joinState.prs[104].base = 'main';
        await saveLanding(f, { join: f.joinState, landing: { merge: f.merged, head: f.a } });
      }
      const issues = githubIssues(
        {
          ...f.config,
          prerequisites: f.config.prerequisites.map(({ issue, pr, commit }) => ({
            issue,
            pr,
            commit,
          })),
        },
        f.readGitHub
      );
      if (!issues.reconcile) throw new Error('Missing reconciliation');
      await Effect.runPromise(issues.reconcile());
      const head = f.git('ls-remote', '--heads', 'origin', 'refs/heads/C').split(/\s/)[0];
      expect(f.git('log', '--format=%s', `${f.merged}..${head}`)).toBe('C\nD\nB');
      expect(f.git('rev-list', '--merges', `${f.merged}..${head}`)).toBe('');
    } finally {
      await f.close();
    }
  }
);
it.each([false, true])(
  'distinguishes automatic retarget from a known pre-landing external edit across reopen %s',
  async (knownExternal) => {
    const f = await fixture();
    try {
      const initial = JSON.parse(await readFile(f.host.configFile, 'utf8'));
      const state = initial.join;
      const a = f.git('rev-parse', 'A');
      const b = f.git('rev-parse', 'B');
      const config = {
        project: f.host.repository,
        base: f.host.base,
        prerequisites: [
          { issue: 1, pr: 101, commit: a, parent: f.host.base, prBase: 'main', branch: 'A' },
          { issue: 2, pr: 102, commit: b, parent: a, prBase: 'A', branch: 'B' },
          { issue: 3, pr: 103, commit: f.d, parent: b, prBase: 'B', branch: 'D' },
          { issue: 4, pr: 104, commit: f.c, parent: a, prBase: 'A', branch: 'C' },
        ],
        joins: {
          directory: join(f.host.directory, 'joins'),
          binary: f.host.binary,
          projectId: 'project-id',
          ...f.host.mcp,
        },
      };
      if (knownExternal) state.prs[102].base = 'main';
      await saveLanding(f, { join: state });
      const read = knownExternal ? undefined : f.readGitHub;
      const observing = githubIssues(config, read);
      if (!observing.reconcile) throw new Error('Missing reconciliation');
      await Effect.runPromise(observing.reconcile());
      f.git('switch', 'main');
      await writeFile(join(f.host.repository, 'advance.txt'), 'default advance');
      f.git('add', '.');
      f.git('commit', '-m', 'advance');
      f.git('cherry-pick', a);
      const merged = f.git('rev-parse', 'HEAD');
      f.git('push', 'origin', 'main');
      f.git('switch', '--detach', f.host.base);
      Object.assign(state.prs[101], { base: 'main', state: 'MERGED' });
      state.prs[102].base = 'main';
      await writeFile(join(f.host.directory, 'join-live.json'), JSON.stringify(state));
      await saveLanding(f, { join: state, landing: { merge: merged, head: a } });
      const reopened = githubIssues(config, read);
      if (!reopened.reconcile || !reopened.recoveries) throw new Error('Missing reconciliation');
      await Effect.runPromise(reopened.reconcile());
      const bHead = f.git('ls-remote', '--heads', 'origin', 'refs/heads/B').split(/\s/)[0];
      if (knownExternal) {
        expect(bHead).toBe(b);
        expect(await Effect.runPromise(reopened.recoveries())).toContainEqual(
          expect.objectContaining({
            issue: 2,
            active: false,
            progress: expect.stringContaining('manual recovery'),
          })
        );
        expect(
          (await f.host.calls()).filter((call) => call.args[0] === 'pr' && call.args[1] === 'edit')
        ).toHaveLength(0);
      } else {
        expect(bHead).not.toBe(b);
        const head = f.git('ls-remote', '--heads', 'origin', 'refs/heads/C').split(/\s/)[0];
        expect(f.git('log', '--format=%s', `${merged}..${head}`)).toBe('C\nD\nB');
        expect(await Effect.runPromise(reopened.recoveries())).toEqual([]);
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
])('reconciles an owned CI repair after replay %j', async (options) => {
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

it('preserves operator edits in the interrupted automatic conflict worktree during agent handoff', async () => {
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
});

it('restacks descendants of an accepted middle replay repair without losing the repair or replaying landed A', async () => {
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
    expect(await Effect.runPromise(required(f.issues.repairReplay)(intent, pr.commit))).toBe(true);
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
});

it.each(['SIMPLE', 'COMPLEX'] as const)(
  'recovers %s conflicts in descendants of a CI repair',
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
  { retired: false, pending: false },
  { retired: true, pending: false },
  { retired: false, pending: true },
  { retired: true, pending: true },
])(
  'admits owned CI repair across authenticated target retirement: %j',
  async ({ retired, pending }) => {
    const f = await fixture({ groups: true });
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
      const root = join(f.host.directory, 'joins');
      const original = (await readdir(root)).find((value) => /^[a-f0-9]{64}$/.test(value));
      if (!original) throw new Error('Missing operation');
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
          expect(
            await Effect.runPromise(required(f.reopen().repairReplay)(intent, before.commit))
          ).toBe(false);
          expect(
            (await readdir(join(root, original))).filter((value) => value.startsWith('comparison-'))
          ).toEqual([]);
          await unlink(name);
        }
      }
      expect(
        await Effect.runPromise(required(f.reopen().repairReplay)(intent, before.commit))
      ).toBe(true);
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
      expect(
        await Effect.runPromise(required(f.reopen().repairReplay)(intent, before.commit))
      ).toBe(true);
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

it('finishes scheduler admission when an admitted repair waits for COMPLEX descendant review', async () => {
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
    expect(await Effect.runPromise(required(f.issues.repairReplay)(intent, pr.commit))).toBe(true);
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
});

function required<T>(value: T): NonNullable<T> {
  if (value === null || value === undefined) throw new Error('Expected a required test value');
  return value;
}

it('retains actual restack processing starts across observation and adapter replacement', async () => {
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
});

it('excludes replay review queued for capacity without changing its retained processing start', async () => {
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
    const requeued = await Effect.runPromise(f.issues.restackActivities?.() ?? Effect.succeed([]));
    expect(requeued.filter((item) => item.active)).toEqual([]);
    expect(requeued[0]?.startedAt).toBe(startedAt);
  } finally {
    await f.close();
  }
});

it('keeps completed restack reporting retired while an owning CI repair is only reserved', async () => {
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
});

it('starts successor restack timing independently of the completed generation', async () => {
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
});
