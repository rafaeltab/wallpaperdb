import { readFile, writeFile, readdir, rename } from 'node:fs/promises';
import { join } from 'node:path';
import { Effect } from 'effect';
import { expect, it } from 'vitest';
import { reuseGitAncestry } from './fixtures/git-ancestry.js';
import { joinFixture } from './fixtures/join.js';
import { gitRebaseSource } from '../src/adapters/git/index.js';
import { t3RebaseResolver, t3Restacker } from '../src/adapters/t3/index.js';
import { managedRebase, type RebaseProgress } from '../src/capabilities/rebase/index.js';
import { publisher, readRecord } from '../src/platform/index.js';
// classification/uncertain: service-composition/integration — every test here: capability exercised with real git, stores and fake CLI processes; capability permits only unit, so is service-composition right or should this be driven-adapter/integration?
import { serviceCompositionTests } from './helpers/tags.js';

const fixture = async (options: Parameters<typeof joinFixture>[0] = {}) => {
  const f = await joinFixture({
    ...options,
    looseHeadReads:
      options.inProcess === true && !options.staleHead && options.looseHeadReads !== false,
  });
  if (options.inProcess === true && !options.staleHead) reuseGitAncestry(f.host.repository);
  return f;
};

const persistentFixture = (options: Parameters<typeof joinFixture>[0]) =>
  fixture({ persistentT3Reads: true, ...options });

function managedConflictOperation(f: Awaited<ReturnType<typeof persistentFixture>>) {
  const source = gitRebaseSource(f.host.repository);
  const rebase = managedRebase(
    {
      observe: () =>
        Effect.succeed({
          pr: 104,
          url: 'https://github.com/rafaeltab/wallpaperdb/pull/104',
          branch: 'C',
          head: f.c,
          target: 'A',
          targetHead: f.git('rev-parse', 'A'),
          open: true,
          sameRepository: true,
          checks: [],
        }),
      observeComparison: () => Effect.die('Unexpected publication comparison'),
      targetHistory: () => Effect.succeed({ kind: 'observed', previousHeads: [] }),
      retarget: () => Effect.die('Unexpected target change'),
    },
    source,
    t3RebaseResolver({
      binary: f.host.binary,
      projectId: 'project-id',
      project: f.host.repository,
      directory: join(f.host.directory, 'managed-conflicts'),
      ...f.host.mcp,
    })
  );
  const request = {
    actionId: 'move-104',
    topic: { pr: 104, head: f.c },
    destination: { kind: 'branch' as const, branch: 'D' },
  };
  const checkpoint = async (before?: RebaseProgress) => {
    const advance = await Effect.runPromise(rebase.advance(request, before));
    if (advance.kind !== 'checkpoint') throw new Error(JSON.stringify(advance));
    return advance.progress;
  };
  return { source, rebase, request, checkpoint };
}

it.each([
  {
    classification: 'SIMPLE',
    nextClassification: 'SIMPLE',
    changeHead: true,
    reason: 'Resolution head changed before publication',
  },
  {
    classification: 'COMPLEX',
    nextClassification: 'COMPLEX',
    changeHead: true,
    reason: 'Resolution head changed before focused review',
  },
  {
    classification: 'SIMPLE',
    nextClassification: 'COMPLEX',
    changeHead: false,
    reason: 'Resolution classification changed after acceptance',
  },
] as const)(
  'settles a superseded resolution: $reason',
  serviceCompositionTests,
  async ({ classification, nextClassification, changeHead, reason }) => {
    const f = await persistentFixture({ conflict: true, restack: { outcome: classification } });
    try {
      const { source, rebase, request, checkpoint } = managedConflictOperation(f);
      const conflicted = await checkpoint(await checkpoint());
      const accepted = await checkpoint(conflicted);
      expect(accepted.phase).toBe(classification === 'COMPLEX' ? 'reviewing' : 'replayed');
      // A restart may precede the durable write of an accepted simple replay.
      const retained = classification === 'COMPLEX' ? accepted : conflicted;

      // A follow-up in the same worker changes the head or classification
      // while Factory is still reconciling the previous accepted candidate.
      const path = join(f.host.directory, 'restacker.json');
      const worker = JSON.parse(await readFile(path, 'utf8'));
      const worktree = worker.thread.worktreePath;
      if (changeHead) {
        await writeFile(join(worktree, 'shared.txt'), 'Follow-up resolution at a new head');
        f.git('-C', worktree, 'commit', '-am', 'Revise the accepted candidate');
      }
      const revised = f.git('-C', worktree, 'rev-parse', 'HEAD');
      const runId = 'follow-up';
      worker.thread.latestRunId = runId;
      worker.thread.runCount += 1;
      worker.messages.push({
        role: 'assistant',
        runId,
        text:
          `<RESTACK>${nextClassification}</RESTACK>\n` +
          JSON.stringify({
            version: 1,
            kind: 'state',
            jobId: worker.operation,
            implemented: '104',
            base: f.d,
            checked: revised,
            checks: { format: true, lint: true, tests: true, coverage: true, crap: true },
          }),
      });
      const updated = join(f.host.directory, 'restacker-updated.tmp');
      await writeFile(updated, JSON.stringify(worker));
      await rename(updated, path);

      expect(await Effect.runPromise(rebase.advance(request, retained))).toEqual({
        kind: 'failed',
        reason,
      });
      expect(await Effect.runPromise(source.remoteHead('C'))).toBe(f.c);
      expect(f.git('-C', worktree, 'rev-parse', 'HEAD')).toBe(revised);
    } finally {
      await f.close();
    }
  }
);

it.each(['merge', 'apply'])(
  'settles a cancelled managed worker during a %s rebase',
  serviceCompositionTests,
  async (backend) => {
    const f = await persistentFixture({ conflict: true, restack: { outcome: 'COMPLEX' } });
    try {
      f.git('config', 'rebase.backend', backend);
      await configure(f, {
        stopManagedRebaseAtConflict: true,
        recoveryStatus: 'cancelled',
      });
      const { source, rebase, request, checkpoint } = managedConflictOperation(f);
      const conflict = await checkpoint(await checkpoint());
      expect(await Effect.runPromise(rebase.advance(request, conflict))).toMatchObject({
        kind: 'failed',
        reason: expect.stringContaining('Recovery cancelled'),
      });
      const {
        state: { thread },
      } = await worker(f);
      expect(f.git('-C', thread.worktreePath, 'branch', '--show-current')).toBe('');
      const headName = f.git(
        '-C',
        thread.worktreePath,
        'rev-parse',
        '--path-format=absolute',
        '--git-path',
        `rebase-${backend}/head-name`
      );
      expect((await readFile(headName, 'utf8')).trim()).toBe(`refs/heads/${thread.branch}`);
      expect(f.git('-C', thread.worktreePath, 'ls-files', '-u')).toContain('shared.txt');
      expect(await Effect.runPromise(source.remoteHead('C'))).toBe(f.c);
    } finally {
      await f.close();
    }
  }
);

it(
  'keeps cancellation pending while the worktree is detached outside a rebase',
  serviceCompositionTests,
  async () => {
    const f = await persistentFixture({ conflict: true, restack: { outcome: 'COMPLEX' } });
    try {
      await configure(f, { stopManagedRebaseAtConflict: true, recoveryStatus: 'running' });
      const { source, rebase, request, checkpoint } = managedConflictOperation(f);
      const conflict = await checkpoint(await checkpoint());
      expect(await Effect.runPromise(rebase.advance(request, conflict))).toEqual({
        kind: 'pending',
      });
      const { path, state } = await worker(f);
      const { branch, worktreePath } = state.thread;
      f.git('-C', worktreePath, 'rebase', '--abort');
      f.git('-C', worktreePath, 'switch', '--detach', branch);
      state.thread.status = 'cancelled';
      await writeFile(path, JSON.stringify(state));

      expect(await Effect.runPromise(rebase.advance(request, conflict))).toEqual({
        kind: 'pending',
      });
      f.git('-C', worktreePath, 'switch', branch);
      expect(await Effect.runPromise(rebase.advance(request, conflict))).toEqual({
        kind: 'failed',
        reason: expect.stringContaining('Recovery cancelled'),
      });
      const calls = await f.host.calls();
      expect(calls.filter((call) => call.args[1] === 'start')).toHaveLength(1);
      expect(calls.filter((call) => call.args[1] === 'send')).toHaveLength(0);
      expect(await Effect.runPromise(source.remoteHead('C'))).toBe(f.c);
    } finally {
      await f.close();
    }
  }
);

async function configure(f: Awaited<ReturnType<typeof joinFixture>>, patch: object) {
  await f.host.save({ ...JSON.parse(await readFile(f.host.configFile, 'utf8')), ...patch });
}
async function worker(f: Awaited<ReturnType<typeof joinFixture>>) {
  const name = (await readdir(f.host.directory)).find(
    (name) => name.startsWith('restacker') && name.endsWith('.json')
  );
  if (!name) throw new Error('Missing recovery worker');
  const path = join(f.host.directory, name);
  return { path, state: JSON.parse(await readFile(path, 'utf8')) };
}

function journaledRestack(f: Awaited<ReturnType<typeof persistentFixture>>) {
  const directory = join(f.host.directory, 'recovery-journal');
  const journal = {
    read: (name: string) => readRecord(directory, name),
    write: publisher(directory),
  };
  const open = (storage = journal) =>
    t3Restacker(
      {
        ...f.host.mcp,
        binary: f.host.binary,
        project: f.host.repository,
        projectId: 'project-id',
      },
      {
        id: 'ace104',
        issue: 4,
        pr: 'https://github.com/rafaeltab/wallpaperdb/pull/104',
        oldHead: f.c,
        parent: f.git('rev-parse', 'A'),
        onto: f.d,
        context: '',
      },
      storage
    );
  return { journal, open };
}

it(
  'binds the winning worker without launching when a competing caller claims the restack',
  serviceCompositionTests,
  async () => {
    const f = await persistentFixture({
      inProcess: true,
      conflict: true,
      restack: { outcome: 'SIMPLE' },
    });
    try {
      const { journal, open } = journaledRestack(f);
      const competing = open();
      const losing = open({
        ...journal,
        write: async (name, value) => {
          if (name === 'launch.json') {
            expect(await Effect.runPromise(competing.resolve())).toMatchObject({
              threadId: 'restacker',
              bindingAvailable: true,
            });
            expect(await journal.write(name, value)).toBe(false);
            return false;
          }
          return journal.write(name, value);
        },
      });
      expect(await Effect.runPromise(losing.resolve())).toMatchObject({
        threadId: 'restacker',
        bindingAvailable: true,
      });
      expect(await journal.read('worker.json')).toMatchObject({ threadId: 'restacker' });
      const starts = (await f.host.calls()).filter(
        (call) => call.binary === 't3' && call.args[1] === 'start'
      );
      expect(starts).toHaveLength(1);
    } finally {
      await f.close();
    }
  }
);

it(
  'keeps the first recorded worker when another worker wins the initial journal write',
  serviceCompositionTests,
  async () => {
    const f = await persistentFixture({ conflict: true, restack: { outcome: 'SIMPLE' } });
    try {
      const { journal, open } = journaledRestack(f);
      const winner = { threadId: 'earlier-worker' };
      const losingRestack = open({
        ...journal,
        write: async (name, value) => {
          if (name === 'worker.json') expect(await journal.write(name, winner)).toBe(true);
          return journal.write(name, value);
        },
      });

      expect(await Effect.runPromise(losingRestack.resolve())).toMatchObject({
        phase: 'manual-recovery',
        threadId: winner.threadId,
        bindingAvailable: false,
        progress: expect.stringContaining('owning worker changed'),
      });
      expect(await journal.read('worker.json')).toEqual(winner);
      const calls = await f.host.calls();
      expect(calls.filter((call) => call.args[1] === 'start')).toHaveLength(1);
      expect(calls.filter((call) => call.args[1] === 'send')).toHaveLength(0);
    } finally {
      await f.close();
    }
  }
);

it.each([
  { reply: 'before', kind: 'state', reason: 'Reconcile the inconsistent current recovery state.' },
  { reply: 'after', kind: 'migration', reason: 'Migrate once to version 1.' },
])(
  'uses only replies after the last exact recovery instruction: $reply',
  serviceCompositionTests,
  async ({ reply, kind, reason }) => {
    const f = await persistentFixture({
      inProcess: true,
      conflict: true,
      restack: { outcome: 'SIMPLE' },
    });
    try {
      await configure(f, { recoveryStatus: 'running' });
      const { journal, open } = journaledRestack(f);
      await Effect.runPromise(open().resolve());
      const { path, state } = await worker(f);
      const instruction = { role: 'user', text: 'Factory instruction ace104:resolve.' };
      const legacy = {
        role: 'assistant',
        runId: 'resolve-run',
        text: JSON.stringify({ operation: 'ace104', commit: state.head, outcome: 'incomplete' }),
      };
      state.messages = [
        instruction,
        ...(reply === 'before' ? [legacy] : []),
        instruction,
        ...(reply === 'after' ? [legacy] : []),
        { ...instruction, role: 'assistant', runId: 'resolve-run' },
        { role: 'user', text: 'Factory instruction ace104:resolve' },
        { role: 'user', text: 'Factory instruction ace104:review.' },
      ];
      state.thread.status = 'completed';
      await writeFile(`${path}.next`, JSON.stringify(state));
      await rename(`${path}.next`, path);
      await configure(f, { recoveryStatus: 'completed' });

      await Effect.runPromise(open().resolve());
      expect(await journal.read('reconciliation-1.json')).toMatchObject({
        phase: 'resolve',
        kind,
        threadId: 'restacker',
        runId: 'resolve-run',
      });
      const sends = (await f.host.calls()).filter((call) => call.args[1] === 'send');
      expect(sends.map((call) => call.args[2])).toEqual(['restacker']);
      expect(sends[0]?.args[3]).toContain(reason);
    } finally {
      await f.close();
    }
  }
);

it(
  'delivers the persisted reconciliation intention after losing a competing reservation',
  serviceCompositionTests,
  async () => {
    const f = await persistentFixture({
      conflict: true,
      restack: { outcome: 'SIMPLE', stale: true, resolveRunCount: 22, resolveOrdinal: 7 },
    });
    try {
      const { journal, open } = journaledRestack(f);
      const intention = 'reconciliation-1.json';
      const winner = {
        index: 1,
        phase: 'resolve',
        kind: 'migration',
        attempts: 0,
        migrated: true,
        threadId: 'restacker',
        runId: 'resolve-run',
        ordinal: 7,
        progress: 'Migrating recovery response to version 1',
      };
      const losingRestack = open({
        ...journal,
        write: async (name, value) => {
          if (name === intention) expect(await journal.write(name, winner)).toBe(true);
          return journal.write(name, value);
        },
      });

      expect(await Effect.runPromise(losingRestack.resolve())).toMatchObject({
        phase: 'resolving',
        progress: winner.progress,
      });
      expect(await journal.read(intention)).toEqual(winner);
      expect(await journal.read('reconciliation-send-1.json')).toEqual(winner);
      const sends = (await f.host.calls()).filter((call) => call.args[1] === 'send');
      expect(sends.map((call) => call.args[2])).toEqual(['restacker']);
      expect(sends[0]?.args[3]).toContain(
        'Restack reconciliation ace104:1. Your response format is obsolete or unsupported.'
      );
    } finally {
      await f.close();
    }
  }
);

it(
  'keeps the send claim without delivering after cancellation and reopen',
  serviceCompositionTests,
  async () => {
    const f = await persistentFixture({
      conflict: true,
      restack: { outcome: 'SIMPLE', stale: true },
    });
    try {
      const { journal, open } = journaledRestack(f);
      const claim = 'reconciliation-send-1.json';
      const interrupted = open({
        ...journal,
        write: async (name, value) => {
          const written = await journal.write(name, value);
          if (written && name === claim) {
            const { state } = await worker(f);
            await journal.write('cancelled.json', {
              threadId: state.thread.threadId,
              runId: state.thread.latestRunId,
            });
          }
          return written;
        },
      });
      await Effect.runPromise(interrupted.resolve());
      const retained = await journal.read(claim);
      expect(retained).toEqual(await journal.read('reconciliation-1.json'));
      expect(retained).toMatchObject({ index: 1, kind: 'state', runId: 'resolve-run' });
      expect(await Effect.runPromise(open().resolve())).toMatchObject({
        phase: 'manual-recovery',
        active: false,
      });
      expect(await journal.read(claim)).toEqual(retained);
      expect(await journal.read('reconciliation-2.json')).toBeNull();
      expect((await f.host.calls()).filter((call) => call.args[1] === 'send')).toHaveLength(0);
    } finally {
      await f.close();
    }
  }
);
