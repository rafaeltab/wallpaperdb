import { readFile, writeFile, readdir, rename, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { Effect } from 'effect';
import { expect, it } from 'vitest';
import { reuseGitAncestry } from '@wallpaperdb/factory-test-fixtures';
import { joinFixture } from './fixtures/join.js';
import { gitRebaseSource } from '@wallpaperdb/factory-adapter-git';
import {
  t3RebaseResolver,
  t3Restacker,
  type T3Observations,
} from '@wallpaperdb/factory-adapter-t3';
import { managedRebase, type RebaseProgress } from '@wallpaperdb/factory-capabilities/rebase';
import { publisher, readRecord } from '@wallpaperdb/factory-platform';
// classification/uncertain: service-composition/integration — every test here: capability exercised with real git, stores and fake CLI processes; capability permits only unit, so is service-composition right or should this be driven-adapter/integration?
import { serviceCompositionTests } from '@wallpaperdb/factory-test-fixtures';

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

type RestackConfig = Parameters<typeof t3Restacker>[0];
type RestackJournal = Parameters<typeof t3Restacker>[2];

function journaledRestack(
  f: Awaited<ReturnType<typeof persistentFixture>>,
  settings: Partial<RestackConfig> = {},
  journal: RestackJournal = {
    read: (name: string) => readRecord(join(f.host.directory, 'recovery-journal'), name),
    write: publisher(join(f.host.directory, 'recovery-journal')),
  }
) {
  const open = (storage = journal) =>
    t3Restacker(
      {
        ...f.host.mcp,
        binary: f.host.binary,
        project: f.host.repository,
        projectId: 'project-id',
        ...settings,
      },
      {
        id: 'ace104',
        mode: 'managed-conflict',
        number: 104,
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

const callsTo = async (f: Awaited<ReturnType<typeof joinFixture>>, command: string) =>
  (await f.host.calls()).filter((call) => call.args[1] === command);
const resolved = (restack: ReturnType<typeof t3Restacker>) => Effect.runPromise(restack.resolve());
const reviewed = (restack: ReturnType<typeof t3Restacker>, commit: string) =>
  Effect.runPromise(restack.review(commit));
async function workerHead(f: Awaited<ReturnType<typeof joinFixture>>) {
  const { state } = await worker(f);
  return f.git('-C', state.thread.worktreePath, 'rev-parse', 'HEAD');
}
function memoryJournal() {
  const records = new Map<string, unknown>();
  return {
    records,
    read: async (name: string) => records.get(name) ?? null,
    write: async (name: string, value: unknown) => {
      if (records.has(name)) return false;
      records.set(name, value);
      return true;
    },
  };
}
async function routeT3Race(
  binary: string,
  original: string,
  injectRace: string,
  marker: string,
  command: readonly [string, string] = ['thread', 'show']
) {
  const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
  // Route only the observed command through the injector until it writes its marker.
  await writeFile(
    binary,
    `#!/bin/sh
if [ "$1" = ${quote(command[0])} ] && [ "$2" = ${quote(command[1])} ] && [ ! -e ${quote(marker)} ]; then
  exec ${quote(injectRace)} "$@"
fi
exec ${quote(original)} "$@"
`,
    { mode: 0o700 }
  );
}

it(
  'retries recovery preparation after a capability failure without claiming an external launch',
  serviceCompositionTests,
  async () => {
    const execution = {
      model: 'gpt-6.2-sol',
      effort: 'high',
      mode: 'fast' as const,
      permissionLevel: 'auto' as const,
    };
    const f = await persistentFixture({
      inProcess: true,
      conflict: true,
      restack: { outcome: 'SIMPLE', review: true },
    });
    try {
      const { journal, open } = journaledRestack(f, { readExecution: async () => execution });
      const configuration = JSON.parse(await readFile(f.host.configFile, 'utf8'));
      await f.host.save({
        ...configuration,
        executionCatalog: {
          runtimeMode: 'full-access',
          providers: [
            { providerInstanceId: 'codex', constraints: ['Temporarily unavailable'], models: [] },
          ],
        },
      });
      await expect(resolved(open())).rejects.toMatchObject({ _tag: 'Unavailable' });
      expect(await callsTo(f, 't3_thread_launch')).toHaveLength(0);
      expect(await journal.read('launch.json')).toBeNull();
      await f.host.save(configuration);
      await resolved(open());
      await resolved(open());
      expect(await callsTo(f, 't3_thread_launch')).toHaveLength(1);
    } finally {
      await f.close();
    }
  }
);

it(
  'retains configured recovery execution across restart and uses it for focused reviews',
  serviceCompositionTests,
  async () => {
    let execution = {
      model: 'gpt-6.2-sol',
      effort: 'high',
      mode: 'fast' as const,
      permissionLevel: 'auto' as const,
    };
    const original = execution;
    const f = await persistentFixture({
      inProcess: true,
      conflict: true,
      restack: { outcome: 'COMPLEX', review: true },
    });
    try {
      const { open } = journaledRestack(f, { readExecution: async () => execution });
      await resolved(open());
      execution = { ...execution, model: 'gpt-6.1-sol' };
      expect(await resolved(open())).toMatchObject({ classification: 'COMPLEX' });
      expect(await reviewed(open(), await workerHead(f))).toBe(true);
      const launches = await callsTo(f, 't3_thread_launch');
      expect(launches).toHaveLength(1);
      expect(JSON.parse(launches[0].args[2])).toMatchObject({
        modelSelection: { model: original.model },
        runtimeMode: 'auto',
      });
      const review = (await callsTo(f, 'send'))[0];
      expect(review?.args[3]).toContain('Codex model gpt-6.2-sol');
      expect(review?.args[3]).toContain("serviceTier: 'priority'");
    } finally {
      await f.close();
    }
  }
);

it(
  'launches recovery on Claude and keeps Claude settings for its focused review',
  serviceCompositionTests,
  async () => {
    const execution = {
      provider: 'claudeAgent' as const,
      model: 'claude-opus-5-5',
      effort: 'max',
      mode: 'standard' as const,
      ultracode: true,
      permissionLevel: 'auto' as const,
    };
    const f = await persistentFixture({
      inProcess: true,
      conflict: true,
      restack: { outcome: 'COMPLEX', review: true },
    });
    try {
      const configuration = JSON.parse(await readFile(f.host.configFile, 'utf8'));
      await f.host.save({
        ...configuration,
        executionCatalog: {
          runtimeMode: 'full-access',
          providers: [
            {
              providerInstanceId: 'claudeAgent',
              constraints: [],
              models: [
                {
                  id: 'claude-opus-5-5',
                  options: [
                    { id: 'effort', values: ['max'] },
                    { id: 'ultracode', values: [false, true] },
                    { id: 'fastMode', values: [false, true] },
                  ],
                },
              ],
            },
          ],
        },
      });
      const { open } = journaledRestack(f, { readExecution: async () => execution });
      await resolved(open());
      expect(await resolved(open())).toMatchObject({ classification: 'COMPLEX' });
      expect(await reviewed(open(), await workerHead(f))).toBe(true);
      const launches = await callsTo(f, 't3_thread_launch');
      expect(launches).toHaveLength(1);
      expect(JSON.parse(launches[0].args[2]).modelSelection).toEqual({
        instanceId: 'claudeAgent',
        model: 'claude-opus-5-5',
        options: [
          { id: 'effort', value: 'max' },
          { id: 'fastMode', value: false },
          { id: 'ultracode', value: true },
        ],
      });
      const review = (await callsTo(f, 'send'))[0];
      expect(review?.args[3]).toContain(
        'Claude model claude-opus-5-5 on T3 provider instance claudeAgent'
      );
    } finally {
      await f.close();
    }
  }
);

it(
  'launches recovery on Antigravity and keeps Antigravity settings for its focused review',
  serviceCompositionTests,
  async () => {
    const execution = {
      provider: 'antigravity' as const,
      model: 'gemini-4-neon',
      effort: 'high',
      mode: null,
      permissionLevel: 'full-access' as const,
    };
    const f = await persistentFixture({
      inProcess: true,
      conflict: true,
      restack: { outcome: 'COMPLEX', review: true },
    });
    try {
      const configuration = JSON.parse(await readFile(f.host.configFile, 'utf8'));
      await f.host.save({
        ...configuration,
        executionCatalog: {
          runtimeMode: 'full-access',
          providers: [
            {
              providerInstanceId: 'antigravity',
              constraints: [],
              runtimeModes: ['approval-required', 'auto-accept-edits', 'full-access'],
              models: [
                {
                  id: 'gemini-4-neon',
                  options: [{ id: 'thought_level', values: ['high'] }],
                },
              ],
            },
          ],
        },
      });
      const { open } = journaledRestack(f, { readExecution: async () => execution });
      await resolved(open());
      expect(await resolved(open())).toMatchObject({ classification: 'COMPLEX' });
      expect(await reviewed(open(), await workerHead(f))).toBe(true);
      const launches = await callsTo(f, 't3_thread_launch');
      expect(launches).toHaveLength(1);
      expect(JSON.parse(launches[0].args[2]).modelSelection).toEqual({
        instanceId: 'antigravity',
        model: 'gemini-4-neon',
        options: [{ id: 'thought_level', value: 'high' }],
      });
      const review = (await callsTo(f, 'send'))[0];
      expect(review?.args[3]).toContain(
        'Antigravity model gemini-4-neon on T3 provider instance antigravity'
      );
    } finally {
      await f.close();
    }
  }
);

it(
  'does not adopt a recovery thread bound to a different provider',
  serviceCompositionTests,
  async () => {
    const f = await persistentFixture({
      inProcess: true,
      conflict: true,
      restack: { outcome: 'COMPLEX', review: true, reportedProvider: 'claudeAgent' },
    });
    try {
      const { open } = journaledRestack(f, {
        readExecution: async () => ({
          model: 'gpt-6.2-sol',
          effort: null,
          mode: null,
          permissionLevel: null,
        }),
      });
      await resolved(open());
      expect(await resolved(open())).not.toHaveProperty('commit');
      expect(await reviewed(open(), await workerHead(f))).toBe(false);
      expect(await callsTo(f, 't3_thread_launch')).toHaveLength(1);
      expect(await callsTo(f, 'send')).toHaveLength(0);
    } finally {
      await f.close();
    }
  }
);

it(
  'includes the actual shared TypeScript union in resolution and fenced in focused review instructions',
  serviceCompositionTests,
  async () => {
    const f = await persistentFixture({
      inProcess: true,
      conflict: true,
      restack: { outcome: 'COMPLEX', review: true },
    });
    try {
      const { open } = journaledRestack(f);
      await resolved(open());
      await reviewed(open(), await workerHead(f));
      const calls = (await f.host.calls()).filter((call) =>
        ['start', 'send'].includes(call.args[1])
      );
      expect(calls.map((call) => call.args[1])).toEqual(['start', 'send']);
      for (const call of calls) {
        expect(call.args[3]).toContain('type AgentResponse =');
        expect(call.args[3]).toContain(
          "kind: 'dependencies'; jobId: string; requireUnimplementedIssues: string[] };"
        );
      }
      expect(calls[1]?.args[3]).toContain('```typescript\ntype AgentResponse =');
      expect(calls[1]?.args[3]).toContain('requireUnimplementedIssues: string[] };\n```');
    } finally {
      await f.close();
    }
  }
);

it(
  'spends the configured reconciliation limit durably on the same idle worker and then requires manual recovery',
  serviceCompositionTests,
  async () => {
    const f = await persistentFixture({
      inProcess: true,
      conflict: true,
      restack: { outcome: 'SIMPLE', stale: true },
    });
    try {
      const { open } = journaledRestack(f, { reconciliationLimit: 2 });
      for (let n = 0; n < 3; n++) await resolved(open());
      const result = await resolved(open());
      expect(result).not.toHaveProperty('commit');
      expect(result).toMatchObject({
        phase: 'manual-recovery',
        active: false,
        progress: expect.stringContaining('limit'),
      });
      expect(await callsTo(f, 'start')).toHaveLength(1);
      expect(await callsTo(f, 'send')).toHaveLength(2);
    } finally {
      await f.close();
    }
  }
);

it.each([true, false])(
  'validates a combined recovery classification and receipt without accepting incomplete checks: %s',
  serviceCompositionTests,
  async (complete) => {
    const f = await persistentFixture({
      inProcess: true,
      conflict: true,
      restack: { outcome: 'COMPLEX', review: true },
    });
    try {
      await configure(f, { recoveryStatus: 'running' });
      const { open } = journaledRestack(f);
      await resolved(open());
      const { path, state } = await worker(f);
      const reply = state.messages.at(-1);
      const [classification, json] = reply.text.split('\n');
      const receipt = JSON.parse(json);
      receipt.checks.tests = complete;
      reply.text = `${classification}\n${JSON.stringify(receipt)}`;
      state.thread.status = 'completed';
      await writeFile(path, JSON.stringify(state));
      await configure(f, { recoveryStatus: 'completed' });
      const result = await resolved(open());
      const reconciliation = (await callsTo(f, 'send')).filter((call) =>
        call.args[3].includes('Restack reconciliation ')
      );
      expect(reconciliation).toHaveLength(complete ? 0 : 1);
      if (complete) expect(result).toMatchObject({ classification: 'COMPLEX' });
      else expect(result).not.toHaveProperty('commit');
    } finally {
      await f.close();
    }
  }
);

it.each(['valid', 'unrelated', 'missing-object'] as const)(
  'accepts a completed resolution only with valid onto ancestry: %s',
  serviceCompositionTests,
  async (kind) => {
    const inProcess = kind !== 'missing-object';
    const f = await persistentFixture({
      inProcess,
      conflict: true,
      restack: { outcome: 'SIMPLE' },
    });
    try {
      await configure(f, { recoveryStatus: 'running' });
      const { open } = journaledRestack(f);
      await resolved(open());
      const { path, state } = await worker(f);
      if (kind === 'unrelated') {
        // The receipt names the unrelated head, so only its missing onto ancestry rejects it.
        const resolvedHead = f.git('-C', state.thread.worktreePath, 'rev-parse', 'HEAD');
        f.git('-C', state.thread.worktreePath, 'reset', '--hard', f.c);
        for (const message of state.messages)
          message.text = message.text.replaceAll(resolvedHead, f.c);
      }
      if (kind === 'missing-object') {
        // Remove the required onto object only in this isolated fixture repository.
        const objects = join(f.host.repository, f.git('rev-parse', '--git-common-dir'), 'objects');
        await unlink(join(objects, f.d.slice(0, 2), f.d.slice(2)));
      }
      state.thread.status = 'completed';
      await writeFile(path, JSON.stringify(state));
      await configure(f, { recoveryStatus: 'completed' });
      if (kind === 'missing-object')
        expect(await Effect.runPromise(Effect.flip(open().resolve()))).toMatchObject({
          _tag: 'Unavailable',
          cause: { code: 128 },
        });
      else if (kind === 'unrelated') expect(await resolved(open())).not.toHaveProperty('commit');
      else expect(await resolved(open())).toMatchObject({ classification: 'SIMPLE' });
    } finally {
      await f.close();
    }
  }
);

it.each(['state', 'combined-state', 'dependencies', 'legacy', 'notification'])(
  'keeps latest $0 recovery evidence coherent across malformed input and restart',
  serviceCompositionTests,
  async (kind) => {
    const f = await persistentFixture({
      inProcess: true,
      conflict: true,
      restack: { outcome: 'SIMPLE' },
    });
    try {
      await configure(f, { recoveryStatus: 'running' });
      const { open } = journaledRestack(f, { reconciliationLimit: 1 });
      await resolved(open());
      const { path, state } = await worker(f);
      state.thread.status = 'completed';
      state.messages.push({
        role: 'assistant',
        runId: state.thread.latestRunId,
        text:
          kind === 'notification'
            ? '{"kind":"notification'
            : kind === 'legacy'
              ? `{"operation":${JSON.stringify(state.operation)},"outcome":`
              : kind === 'dependencies'
                ? '{"version":1,"kind":"dependencies","requireUnimplementedIssues":["758"],'
                : `${kind === 'combined-state' ? '<RESTACK>COMPLEX</RESTACK>\n' : ''}{"version":1,"kind":"state","checks":{"lint":false},`,
      });
      await writeFile(path, JSON.stringify(state));
      await configure(f, { recoveryStatus: 'completed' });
      const first = await resolved(open());
      expect(await callsTo(f, 'send')).toHaveLength(kind === 'notification' ? 0 : 1);
      if (kind !== 'notification') expect(first).not.toHaveProperty('commit');
      for (let attempt = 0; attempt < 2; attempt++) await resolved(open());
      expect(await resolved(open())).toMatchObject({
        classification: 'SIMPLE',
        commit: await workerHead(f),
      });
      expect(await callsTo(f, 'start')).toHaveLength(1);
      const sends = await callsTo(f, 'send');
      expect(sends).toHaveLength(kind === 'notification' ? 0 : 1);
      expect(sends.every((call) => call.args[2] === state.thread.threadId)).toBe(true);
    } finally {
      await f.close();
    }
  }
);

it(
  'retains the accepted classification while a focused review child is busy without accepting incomplete review',
  serviceCompositionTests,
  async () => {
    const f = await persistentFixture({
      inProcess: true,
      conflict: true,
      restack: { outcome: 'COMPLEX', review: false },
    });
    try {
      const { open } = journaledRestack(f);
      expect(await resolved(open())).toMatchObject({ classification: 'COMPLEX' });
      const head = await workerHead(f);
      expect(await reviewed(open(), head)).toBe(false);
      const { state } = await worker(f);
      await configure(f, {
        descendants: [{ threadId: 'pending-reviewer', parentThreadId: state.thread.threadId }],
        descendantSnapshots: {
          'pending-reviewer': { status: 'running', activeRunId: 'review-run' },
        },
      });
      const busy = await resolved(open());
      expect(busy).toMatchObject({
        phase: 'reviewing',
        classification: 'COMPLEX',
        progress: 'Awaiting independent review-loop',
      });
      expect(busy).not.toHaveProperty('commit');
      expect(await reviewed(open(), head)).toBe(false);
      expect(await callsTo(f, 'send')).toHaveLength(1);
      const pending = await worker(f);
      pending.state.thread.status = 'waiting';
      pending.state.thread.pendingRequestCount = 1;
      await writeFile(pending.path, JSON.stringify(pending.state));
      expect(await resolved(open())).toMatchObject({
        question: 'Open recovery thread to answer the pending question',
        active: false,
      });
    } finally {
      await f.close();
    }
  }
);

it.each([false, true].flatMap((replace) => [false, true].map((legacy) => ({ replace, legacy }))))(
  'retains the resolution owner before review, replacement=$replace legacy journal=$legacy',
  serviceCompositionTests,
  async ({ replace, legacy }) => {
    const f = await fixture({
      inProcess: true,
      conflict: true,
      restack: { outcome: 'COMPLEX', review: true },
    });
    try {
      const journal = memoryJournal();
      const { open } = journaledRestack(f, {}, journal);
      expect(await resolved(open())).toMatchObject({ classification: 'COMPLEX' });
      expect(journal.records.get('resolution.json')).toMatchObject({ threadId: 'restacker' });
      if (legacy) journal.records.delete('worker.json');
      if (replace) {
        const { path, state } = await worker(f);
        state.requestedThreadId = 'restacker-replaced';
        state.thread.threadId = 'restacker-replaced';
        await writeFile(path, JSON.stringify(state));
      }
      expect(await reviewed(open(), await workerHead(f))).toBe(!replace);
      expect((await callsTo(f, 'send')).map((call) => call.args[2])).toEqual(
        replace ? [] : ['restacker']
      );
      if (replace)
        expect(await resolved(open())).toMatchObject({
          phase: 'manual-recovery',
          active: false,
          progress: expect.stringContaining('owning worker changed'),
        });
    } finally {
      await f.close();
    }
  }
);

it.each(
  ['completed', 'cancelled', 'rolled_back'].flatMap((status) =>
    ['show', 'activity'].map((boundary) => ({ status, boundary }))
  )
)(
  'gates the focused review effect after resolution when its worker becomes $status at $boundary',
  serviceCompositionTests,
  async ({ status, boundary }) => {
    const f = await fixture({
      inProcess: true,
      conflict: true,
      restack: { outcome: 'COMPLEX', review: true },
    });
    try {
      const { open } = journaledRestack(f);
      expect(await resolved(open())).toMatchObject({ classification: 'COMPLEX' });
      const head = await workerHead(f);
      const original = `${f.host.binary}-original`;
      await rename(f.host.binary, original);
      const marker = join(f.host.directory, 'cancel-injected');
      const command: readonly [string, string] =
        boundary === 'show' ? ['thread', 'show'] : ['acp-mcp-call', 't3_thread_read'];
      const injectRace = await f.host.nodeCommand(
        't3-wrapper',
        `
        import { readFileSync, writeFileSync, readdirSync, existsSync } from 'node:fs';
        import { join } from 'node:path';
        import { spawnSync } from 'node:child_process';
        const config = JSON.parse(readFileSync(process.env.FACTORY_FIXTURE, 'utf8'));
        const marker = join(config.directory, 'cancel-injected');
        const [name, action] = ${JSON.stringify(command)};
        if (process.argv[2] === name && process.argv[3] === action && !existsSync(marker)) {
          const name = readdirSync(config.directory).find(n => n.startsWith('restacker') && n.endsWith('.json'));
          const path = join(config.directory, name);
          const state = JSON.parse(readFileSync(path, 'utf8'));
          state.thread.status = ${JSON.stringify(status)};
          writeFileSync(path, JSON.stringify(state));
          writeFileSync(marker, 'true');
        }
        const result = spawnSync(${JSON.stringify(original)}, process.argv.slice(2), { env: process.env, stdio: 'inherit' });
        process.exit(result.status ?? 1);
      `,
        { module: true }
      );
      await routeT3Race(f.host.binary, original, injectRace, marker, command);
      for (let n = 0; n < 2; n++) await reviewed(open(), head);
      expect(await readFile(marker, 'utf8')).toBe('true');
      expect(await callsTo(f, 'send')).toHaveLength(status === 'completed' ? 1 : 0);
      expect(await reviewed(open(), head)).toBe(status === 'completed');
      if (status !== 'completed') {
        const { path, state } = await worker(f);
        state.thread.status = 'completed';
        await writeFile(path, JSON.stringify(state));
        expect(await reviewed(open(), head)).toBe(false);
        expect(await callsTo(f, 'send')).toHaveLength(0);
        expect(await resolved(open())).toMatchObject({
          phase: 'manual-recovery',
          active: false,
          progress: expect.stringContaining('cancelled'),
        });
      }
    } finally {
      await f.close();
    }
  }
);

const staleCheck = 'f'.repeat(40);

it.each(
  [1, 2].flatMap((limit) =>
    ['completed', 'cancelled', 'rolled_back'].map((status) => ({ limit, status }))
  )
)(
  'bounds an unclaimed intent with limit $limit after observing $status',
  serviceCompositionTests,
  async ({ limit, status }) => {
    const f = await persistentFixture({
      inProcess: true,
      conflict: true,
      restack: { outcome: 'SIMPLE' },
    });
    try {
      await configure(f, { recoveryChecked: staleCheck });
      const armed = join(f.host.directory, 'reconciliation-reserved');
      const durable = journaledRestack(f).journal;
      const { open } = journaledRestack(
        f,
        { reconciliationLimit: limit },
        {
          read: durable.read,
          write: async (name, value) => {
            const written = await durable.write(name, value);
            if (written && name === 'reconciliation-1.json') await writeFile(armed, 'true');
            return written;
          },
        }
      );
      const original = `${f.host.binary}-original`;
      await rename(f.host.binary, original);
      const raceMarker = join(f.host.directory, 'race-injected');
      const injectRace = await f.host.nodeCommand(
        't3-wrapper',
        `
      import { readFileSync, writeFileSync, readdirSync, existsSync } from 'node:fs';
      import { join } from 'node:path';
      import { spawnSync } from 'node:child_process';
      const config = JSON.parse(readFileSync(process.env.FACTORY_FIXTURE, 'utf8'));
      const marker = join(config.directory, 'race-injected');
      if (existsSync(join(config.directory, 'reconciliation-reserved')) && !existsSync(marker)) {
        const name = readdirSync(config.directory).find(n => n.startsWith('restacker') && n.endsWith('.json'));
        const path = join(config.directory, name);
        const state = JSON.parse(readFileSync(path, 'utf8'));
        state.thread.status = ${JSON.stringify(status)};
        if (state.thread.status === 'completed') {
          state.thread.runCount += 1;
          state.thread.latestRunId = 'concurrent-completed-run';
        }
        writeFileSync(path, JSON.stringify(state));
        writeFileSync(marker, 'true');
      }
      const result = spawnSync(${JSON.stringify(original)}, process.argv.slice(2), { env: process.env, stdio: 'inherit' });
      process.exit(result.status ?? 1);
    `,
        { module: true }
      );
      await routeT3Race(f.host.binary, original, injectRace, raceMarker);
      await resolved(open());
      const { path, state } = await worker(f);
      state.thread.status = 'completed';
      await writeFile(path, JSON.stringify(state));
      for (let n = 0; n < 3; n++) await resolved(open());
      const result = await resolved(open());
      expect(await readFile(raceMarker, 'utf8')).toBe('true');
      const ready = status === 'completed' && limit === 2;
      expect(await callsTo(f, 'send')).toHaveLength(ready ? 1 : 0);
      if (ready) expect(result).toMatchObject({ commit: await workerHead(f) });
      else
        expect(result).toMatchObject({
          phase: 'manual-recovery',
          active: false,
          progress: expect.stringContaining(status === 'completed' ? 'limit' : 'cancelled'),
        });
    } finally {
      await f.close();
    }
  }
);

it.each([false, true])(
  'lets a later legacy response supersede prior success before migration, corrected=%s',
  serviceCompositionTests,
  async (corrected) => {
    const f = await persistentFixture({
      inProcess: true,
      conflict: true,
      restack: { outcome: 'SIMPLE' },
    });
    try {
      await configure(f, { recoveryStatus: 'running', legacyRecoveryReply: !corrected });
      const { open } = journaledRestack(f);
      await resolved(open());
      const { path, state } = await worker(f);
      state.thread.status = 'completed';
      state.messages.push({
        role: 'assistant',
        runId: state.thread.latestRunId,
        text: JSON.stringify({
          operation: state.operation,
          commit: 'f'.repeat(40),
          outcome: 'incomplete',
        }),
      });
      await writeFile(path, JSON.stringify(state));
      await configure(f, { recoveryStatus: 'completed' });
      for (let n = 0; n < 3; n++) await resolved(open());
      const result = await resolved(open());
      const sends = await callsTo(f, 'send');
      expect(sends).toHaveLength(1);
      expect(sends[0]?.args[3]).toContain('Migrate once to version 1');
      if (corrected) expect(result).toMatchObject({ commit: await workerHead(f) });
      else expect(result).toMatchObject({ phase: 'manual-recovery', active: false });
    } finally {
      await f.close();
    }
  }
);

it(
  'accepts corrected checked and reviewed evidence from the same worker after reconciliation across reopen',
  serviceCompositionTests,
  async () => {
    const restack = { outcome: 'COMPLEX', review: false } as const;
    const f = await persistentFixture({ inProcess: true, conflict: true, restack });
    try {
      await configure(f, { recoveryChecked: staleCheck });
      const { open } = journaledRestack(f);
      await resolved(open());
      expect(await resolved(open())).toMatchObject({ classification: 'COMPLEX' });
      const head = await workerHead(f);
      expect(await reviewed(open(), head)).toBe(false);
      await configure(f, { restack: { ...restack, review: true } });
      await resolved(open());
      expect(await reviewed(open(), head)).toBe(true);
      const sends = await callsTo(f, 'send');
      expect(sends).toHaveLength(3);
      expect(new Set(sends.map((call) => call.args[2]))).toEqual(new Set(['restacker']));
      const [resolution, , review] = sends;
      for (const call of [resolution, review]) {
        expect(call?.args[3]).toContain('Restack reconciliation ');
        expect(call?.args[3]).toContain('```typescript\ntype AgentResponse =');
      }
      expect(resolution?.args[3]).toContain(
        '<RESTACK>SIMPLE</RESTACK> or <RESTACK>COMPLEX</RESTACK>'
      );
      expect(review?.args[3]).toContain('reviewed must match checked');
    } finally {
      await f.close();
    }
  }
);

it(
  'migrates old recovery responses once without consuming the zero state-attempt allowance',
  serviceCompositionTests,
  async () => {
    const f = await persistentFixture({
      inProcess: true,
      conflict: true,
      restack: { outcome: 'SIMPLE' },
    });
    try {
      await configure(f, { legacyRecoveryInitial: true, legacyRecoveryReply: true });
      const { open } = journaledRestack(f, { reconciliationLimit: 0 });
      for (let n = 0; n < 3; n++) await resolved(open());
      const sends = await callsTo(f, 'send');
      expect(sends).toHaveLength(1);
      expect(sends[0]?.args[3]).toContain('Migrate once to version 1');
      expect(await resolved(open())).toMatchObject({
        phase: 'manual-recovery',
        active: false,
        progress: expect.stringContaining('migration failed'),
      });
    } finally {
      await f.close();
    }
  }
);

it(
  'accepts a coherent migrated response, ignoring later unrelated notifications',
  serviceCompositionTests,
  async () => {
    const f = await persistentFixture({
      inProcess: true,
      conflict: true,
      restack: { outcome: 'SIMPLE' },
    });
    try {
      await configure(f, { legacyRecoveryInitial: true });
      const { open } = journaledRestack(f, { reconciliationLimit: 0 });
      await resolved(open());
      const { path, state } = await worker(f);
      const runId = state.thread.latestRunId;
      state.messages.push(
        { role: 'assistant', runId, text: 'Delayed tool finished.' },
        { role: 'assistant', runId, text: JSON.stringify({ event: 'notification' }) }
      );
      await writeFile(path, JSON.stringify(state));
      for (let n = 0; n < 2; n++) await resolved(open());
      expect(await resolved(open())).toMatchObject({ commit: await workerHead(f) });
      const sends = await callsTo(f, 'send');
      expect(sends).toHaveLength(1);
      expect(sends[0]?.args[3]).toContain('Migrate once to version 1');
    } finally {
      await f.close();
    }
  }
);

it(
  'retains an uncertain undelivered send claim without resending or accepting an unbound successful response',
  serviceCompositionTests,
  async () => {
    const f = await fixture({ inProcess: true, conflict: true, restack: { outcome: 'SIMPLE' } });
    try {
      await configure(f, { recoveryChecked: staleCheck, dropRecoverySend: true });
      const { open } = journaledRestack(f);
      await expect(resolved(open())).rejects.toMatchObject({ _tag: 'Unavailable' });
      const { path, state } = await worker(f);
      const prior = JSON.parse(state.messages.at(-1).text.split('\n').at(-1));
      state.thread.runCount += 10;
      state.thread.latestRunId = 'unrelated-wake';
      state.messages.push({
        role: 'assistant',
        runId: 'unrelated-wake',
        text: `<RESTACK>SIMPLE</RESTACK>\n${JSON.stringify({ ...prior, checked: await workerHead(f) })}`,
      });
      await writeFile(path, JSON.stringify(state));
      for (let n = 0; n < 2; n++) await resolved(open());
      expect(await resolved(open())).not.toHaveProperty('commit');
      expect(await callsTo(f, 'send')).toHaveLength(1);
      expect(await callsTo(f, 'start')).toHaveLength(1);
    } finally {
      await f.close();
    }
  }
);

it(
  'reconciles delivered but unacknowledged transport outcomes after reopening without duplicate sends',
  serviceCompositionTests,
  async () => {
    const f = await fixture({ inProcess: true, conflict: true, restack: { outcome: 'SIMPLE' } });
    try {
      await configure(f, { recoveryChecked: staleCheck, loseRecoverySend: true });
      const { open } = journaledRestack(f);
      await expect(resolved(open())).rejects.toMatchObject({ _tag: 'Unavailable' });
      await resolved(open());
      expect(await resolved(open())).toMatchObject({ commit: await workerHead(f) });
      expect(await callsTo(f, 'send')).toHaveLength(1);
      expect(await callsTo(f, 'start')).toHaveLength(1);
    } finally {
      await f.close();
    }
  }
);

it.each(['active', 'wait', 'watch'] as const)(
  'does not spend attempts or send while a recursive descendant has an outstanding %s',
  serviceCompositionTests,
  async (kind) => {
    const f = await persistentFixture({
      inProcess: true,
      conflict: true,
      restack: { outcome: 'SIMPLE', stale: true },
    });
    try {
      await configure(f, { recoveryStatus: 'running' });
      const { open } = journaledRestack(f, { reconciliationLimit: 1 });
      await resolved(open());
      const { path, state } = await worker(f);
      state.thread.status = 'completed';
      await writeFile(path, JSON.stringify(state));
      await configure(f, {
        descendants: [
          { threadId: 'parent-reviewer', parentThreadId: state.thread.threadId },
          { threadId: 'leaf-reviewer', parentThreadId: 'parent-reviewer' },
        ],
        descendantSnapshots: {
          'leaf-reviewer':
            kind === 'active'
              ? { status: 'running', activeRunId: 'leaf-run' }
              : kind === 'wait'
                ? { blockedOnThreadWait: true }
                : { pullRequests: [{ watching: true }] },
        },
      });
      for (let n = 0; n < 2; n++) await resolved(open());
      expect(await callsTo(f, 'send')).toHaveLength(0);
      await configure(f, { descendants: [], descendantSnapshots: {} });
      await resolved(open());
      const result = await resolved(open());
      expect(await callsTo(f, 'send')).toHaveLength(1);
      expect(result).toMatchObject({
        phase: 'manual-recovery',
        active: false,
        progress: expect.stringContaining('limit'),
      });
    } finally {
      await f.close();
    }
  }
);

it(
  'retains cancellation across worker observations and restart without launching or sending again',
  serviceCompositionTests,
  async () => {
    const f = await fixture({ inProcess: true, conflict: true, restack: { outcome: 'SIMPLE' } });
    try {
      await configure(f, { recoveryStatus: 'cancelled' });
      const { open } = journaledRestack(f);
      await resolved(open());
      const { path, state } = await worker(f);
      state.thread.status = 'completed';
      await writeFile(path, JSON.stringify(state));
      await resolved(open());
      expect(await resolved(open())).toMatchObject({
        phase: 'manual-recovery',
        active: false,
        progress: expect.stringContaining('cancelled'),
      });
      expect(await reviewed(open(), await workerHead(f))).toBe(false);
      expect(await callsTo(f, 'send')).toHaveLength(0);
      expect(await callsTo(f, 'start')).toHaveLength(1);
    } finally {
      await f.close();
    }
  }
);

it(
  'uses the shared budget for missing evidence in the subsequent focused review phase',
  serviceCompositionTests,
  async () => {
    const f = await persistentFixture({
      inProcess: true,
      conflict: true,
      restack: { outcome: 'COMPLEX', review: false },
    });
    try {
      const { open } = journaledRestack(f, { reconciliationLimit: 1 });
      expect(await resolved(open())).toMatchObject({ classification: 'COMPLEX' });
      const head = await workerHead(f);
      expect(await reviewed(open(), head)).toBe(false);
      for (let n = 0; n < 2; n++) await resolved(open());
      expect(await reviewed(open(), head)).toBe(false);
      const sends = await callsTo(f, 'send');
      expect(sends).toHaveLength(2);
      expect(sends[1]?.args[3]).toContain(':review. Restack reconciliation');
      expect(await resolved(open())).toMatchObject({ phase: 'manual-recovery', active: false });
    } finally {
      await f.close();
    }
  }
);

it.each(['base', 'checked', 'checks'] as const)(
  'does not accept corrected review evidence with an invalid %s',
  serviceCompositionTests,
  async (field) => {
    const f = await persistentFixture({
      inProcess: true,
      conflict: true,
      restack: { outcome: 'COMPLEX', review: false },
    });
    try {
      const { open } = journaledRestack(f, { reconciliationLimit: 0 });
      expect(await resolved(open())).toMatchObject({ classification: 'COMPLEX' });
      const head = await workerHead(f);
      expect(await reviewed(open(), head)).toBe(false);
      const { path, state } = await worker(f);
      const runId = state.thread.latestRunId;
      const prior = JSON.parse(state.messages.at(-1).text);
      const invalid = {
        ...prior,
        reviewed: prior.checked,
        [field]: field === 'checks' ? { ...prior.checks, tests: false } : f.host.base,
      };
      state.messages.push(
        { role: 'assistant', runId, text: JSON.stringify({ ...prior, reviewed: prior.checked }) },
        { role: 'assistant', runId, text: JSON.stringify(invalid) },
        { role: 'assistant', runId, text: 'Delayed completion' }
      );
      await writeFile(path, JSON.stringify(state));
      expect(await reviewed(open(), head)).toBe(false);
      expect(await resolved(open())).toMatchObject({ phase: 'manual-recovery', active: false });
      expect(await callsTo(f, 'send')).toHaveLength(1);
    } finally {
      await f.close();
    }
  }
);

it.each([false, true])(
  'reconciles an uncertain initial review delivery only from its actual instruction, delivered=%s',
  serviceCompositionTests,
  async (delivered) => {
    const f = await fixture({
      inProcess: true,
      conflict: true,
      restack: { outcome: 'COMPLEX', review: true },
    });
    try {
      const { open } = journaledRestack(f);
      expect(await resolved(open())).toMatchObject({ classification: 'COMPLEX' });
      const head = await workerHead(f);
      await configure(
        f,
        delivered ? { loseInitialReviewSend: true } : { dropInitialReviewSend: true }
      );
      await expect(reviewed(open(), head)).rejects.toMatchObject({ _tag: 'Unavailable' });
      if (delivered) {
        const { path, state } = await worker(f);
        const [instruction, ...replies] = state.messages;
        // Keep the fresh review receipt and present the prompt as an assistant echo.
        await writeFile(
          path,
          JSON.stringify({
            ...state,
            messages: [{ ...instruction, role: 'assistant' }, ...replies],
          })
        );
        expect(await resolved(open())).toMatchObject({
          phase: 'reviewing',
          classification: 'COMPLEX',
          progress: 'Recovery review delivery pending reconciliation',
        });
        expect(await reviewed(open(), head)).toBe(false);
        await writeFile(path, JSON.stringify(state));
      }
      for (let n = 0; n < 2; n++) await resolved(open());
      expect(await reviewed(open(), head)).toBe(delivered);
      expect(await callsTo(f, 'send')).toHaveLength(1);
    } finally {
      await f.close();
    }
  }
);

it(
  'retains the consumed state budget from resolution into focused review',
  serviceCompositionTests,
  async () => {
    const f = await persistentFixture({
      inProcess: true,
      conflict: true,
      restack: { outcome: 'COMPLEX', review: false },
    });
    try {
      await configure(f, { recoveryChecked: staleCheck });
      const { open } = journaledRestack(f, { reconciliationLimit: 1 });
      await resolved(open());
      expect(await resolved(open())).toMatchObject({ classification: 'COMPLEX' });
      const head = await workerHead(f);
      expect(await reviewed(open(), head)).toBe(false);
      for (let n = 0; n < 2; n++) await resolved(open());
      expect(await reviewed(open(), head)).toBe(false);
      const sends = await callsTo(f, 'send');
      expect(sends).toHaveLength(2);
      expect(sends.filter((call) => call.args[3].includes('Restack reconciliation '))).toHaveLength(
        1
      );
      expect(await resolved(open())).toMatchObject({
        phase: 'manual-recovery',
        active: false,
        progress: expect.stringContaining('limit'),
      });
    } finally {
      await f.close();
    }
  }
);

it(
  'does not migrate a second time when the later review response is also old-format',
  serviceCompositionTests,
  async () => {
    const f = await persistentFixture({
      inProcess: true,
      conflict: true,
      restack: { outcome: 'COMPLEX', review: true },
    });
    try {
      await configure(f, { legacyRecoveryInitial: true, legacyReviewReply: true });
      const { open } = journaledRestack(f);
      await resolved(open());
      expect(await resolved(open())).toMatchObject({ classification: 'COMPLEX' });
      const head = await workerHead(f);
      expect(await reviewed(open(), head)).toBe(false);
      for (let n = 0; n < 2; n++) await resolved(open());
      expect(await reviewed(open(), head)).toBe(false);
      const sends = await callsTo(f, 'send');
      expect(sends).toHaveLength(2);
      expect(
        sends.filter((call) => call.args[3].includes('Migrate once to version 1'))
      ).toHaveLength(1);
      expect(await resolved(open())).toMatchObject({
        phase: 'manual-recovery',
        active: false,
        progress: expect.stringContaining('migration failed'),
      });
    } finally {
      await f.close();
    }
  }
);

it(
  'does not transfer a pending reconciliation to a replacement thread with copied valid evidence',
  serviceCompositionTests,
  async () => {
    const f = await persistentFixture({
      inProcess: true,
      conflict: true,
      restack: { outcome: 'SIMPLE' },
    });
    try {
      await configure(f, { recoveryChecked: staleCheck, recoveryStatus: 'running' });
      const { journal, open } = journaledRestack(f);
      await resolved(open());
      const { path, state } = await worker(f);
      state.thread.status = 'completed';
      await writeFile(path, JSON.stringify(state));
      await configure(f, { recoveryStatus: 'completed', cancelRecoveryOnSend: false });
      await resolved(open());
      expect(await journal.read('reconciliation-1.json')).toMatchObject({ threadId: 'restacker' });
      const pending = await worker(f);
      const response = pending.state.messages.at(-1);
      pending.state.requestedThreadId = 'restacker-replaced';
      pending.state.thread.threadId = 'restacker-replaced';
      pending.state.thread.latestRunId = 'replacement-run';
      pending.state.thread.runCount += 2;
      pending.state.messages.push({ ...response, runId: 'replacement-run' });
      await writeFile(pending.path, JSON.stringify(pending.state));
      await resolved(open());
      const result = await resolved(open());
      expect(result).not.toHaveProperty('commit');
      expect(result).toMatchObject({
        phase: 'manual-recovery',
        active: false,
        progress: expect.stringContaining('owning worker changed'),
      });
      expect(await callsTo(f, 'send')).toHaveLength(1);
    } finally {
      await f.close();
    }
  }
);

it.each(['prose', 'malformed', 'invalid-version-one', 'supported-negative'] as const)(
  'requires supported recovery evidence after the migration instruction: %s',
  serviceCompositionTests,
  async (kind) => {
    const f = await persistentFixture({
      inProcess: true,
      conflict: true,
      restack: { outcome: 'SIMPLE' },
    });
    try {
      await configure(f, { legacyRecoveryInitial: true, legacyRecoveryReply: true });
      const { open } = journaledRestack(f, { reconciliationLimit: 2 });
      await resolved(open());
      const { path, state } = await worker(f);
      const reply = state.messages.at(-1);
      reply.text =
        kind === 'prose'
          ? 'I could not complete migration.'
          : kind === 'malformed'
            ? '{"version":1,"kind":"state",'
            : kind === 'invalid-version-one'
              ? JSON.stringify({ version: 1, kind: 'state', jobId: state.operation })
              : JSON.stringify({
                  version: 1,
                  kind: 'state',
                  jobId: state.operation,
                  implemented: state.implemented,
                  base: state.onto,
                  checked: state.head,
                  reviewed: state.head,
                  checks: { format: true, lint: true, tests: false, coverage: true, crap: true },
                });
      await writeFile(path, JSON.stringify(state));
      await configure(f, { legacyRecoveryReply: false });
      const result = await resolved(open());
      const ownSends = (await callsTo(f, 'send')).filter(
        (call) => call.args[2] === state.thread.threadId
      );
      expect(ownSends).toHaveLength(kind === 'supported-negative' ? 2 : 1);
      expect(ownSends[0]?.args[3]).toContain('Migrate once to version 1');
      if (kind === 'supported-negative') {
        expect(ownSends[1]?.args[3]).toContain('Reconcile the inconsistent current recovery state');
      } else {
        expect(result).toMatchObject({
          phase: 'manual-recovery',
          active: false,
          progress: expect.stringContaining('migration failed'),
        });
        expect(await resolved(open())).not.toHaveProperty('commit');
        expect(await callsTo(f, 'send')).toHaveLength(1);
      }
    } finally {
      await f.close();
    }
  }
);

it(
  'completes focused review of a complex managed conflict through t3RebaseResolver',
  serviceCompositionTests,
  async () => {
    const f = await persistentFixture({
      conflict: true,
      restack: { outcome: 'COMPLEX', review: true },
    });
    try {
      const { checkpoint } = managedConflictOperation(f);
      const conflicted = await checkpoint(await checkpoint());
      const reviewing = await checkpoint(conflicted);
      expect(reviewing.phase).toBe('reviewing');
      const replayed = await checkpoint(reviewing);
      expect(replayed.phase).toBe('replayed');
    } finally {
      await f.close();
    }
  }
);

it(
  'observes restack worker discovery and inactivity through live T3 observations',
  serviceCompositionTests,
  async () => {
    const f = await persistentFixture({
      inProcess: true,
      conflict: true,
      restack: { outcome: 'SIMPLE' },
    });
    try {
      const retained: string[] = [];
      let cached:
        | {
            thread: {
              threadId: string;
              projectId: string;
              title: string;
              providerInstanceId: string;
              model: string;
              branch: string | null;
              worktreePath: string | null;
              status: string;
              pendingRequestCount: number;
              latestRunId: string | null;
              runCount: number;
            };
            messages: { role: string; runId?: string; text: string }[];
          }
        | undefined;
      let inactivity: 'idle' | 'active' = 'active';
      const observations = {
        inventoryReady: () => true,
        retainIdentity: (identity: string) => {
          retained.push(identity);
        },
        releaseIdentity: () => {},
        list: (projectId: string) =>
          cached && cached.thread.projectId === projectId
            ? [{ threadId: cached.thread.threadId, title: cached.thread.title }]
            : [],
        show: (threadId: string) => {
          if (!cached || cached.thread.threadId !== threadId)
            throw new Error(`Missing cached thread ${threadId}`);
          return {
            ...cached,
            thread: { ...cached.thread, latestRunOrdinal: cached.thread.runCount },
          };
        },
        activity: (threadId: string) => {
          if (!cached || cached.thread.threadId !== threadId)
            throw new Error(`Missing cached activity ${threadId}`);
          return {
            thread: {
              threadId: cached.thread.threadId,
              latestRunId: cached.thread.latestRunId,
              status: cached.thread.status,
            },
          };
        },
        inactive: () => inactivity,
      } as unknown as T3Observations;

      const { open } = journaledRestack(f, { observations });
      const launched = await resolved(open());
      expect(launched.bindingAvailable).toBe(false);
      expect(retained).toEqual(['Factory restack ace104']);

      cached = (await worker(f)).state;
      const busy = await resolved(open());
      expect(busy.active).toBe(true);
      expect(busy.commit).toBeUndefined();

      inactivity = 'idle';
      const settled = await resolved(open());
      expect(settled.commit).toMatch(/^[a-f0-9]{40}$/);
      expect(settled.classification).toBe('SIMPLE');
    } finally {
      await f.close();
    }
  }
);
