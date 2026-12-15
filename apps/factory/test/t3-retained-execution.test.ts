import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { Effect, Layer } from 'effect';
import { expect, it, vi } from 'vitest';
import { z } from 'zod';
import {
  fileMcpAuthorization,
  t3CiRepair,
  T3RuntimeUnavailable,
  t3Execution,
  t3Observations,
  t3Restacker,
} from '@wallpaperdb/factory-adapter-t3';
import { fileStore, sqliteObservationCheckpoints } from '@wallpaperdb/factory-adapter-store';
import {
  Execution,
  type Intent,
  Issues,
  Job,
  JobLive,
  JobStore,
  type StageRequest,
  Time,
} from '@wallpaperdb/factory-capabilities/job';
import { initializeState } from '@wallpaperdb/factory-platform';
import { protocol } from '@wallpaperdb/factory-test-fixtures';
import { websocketProtocol } from '@wallpaperdb/factory-test-fixtures';
import { drivenAdapterIntegrationTests } from '@wallpaperdb/factory-test-fixtures';

it(
  'retains a manual repair boundary from a provider run in the durable store',
  drivenAdapterIntegrationTests,
  async () => {
    const directory = await mkdtemp(join(tmpdir(), 'factory-retained-manual-repair-'));
    try {
      initializeState(directory);
      const store = fileStore(directory);
      const base = 'a'.repeat(40);
      const dependencies = Layer.mergeAll(
        Layer.succeed(JobStore, store),
        Layer.succeed(Time, { now: () => Effect.succeed(1000) }),
        Layer.succeed(Issues, {
          inspect: () =>
            Effect.succeed({
              open: true,
              author: 'rafaeltab',
              labels: ['ready-for-agent'],
              projectStatus: 'Planned',
              blockers: [],
              blockersReady: true,
              url: 'https://github.com/rafaeltab/wallpaperdb/issues/751',
            }),
          pullRequest: () => Effect.succeed({ kind: 'absent' }),
        }),
        Layer.succeed(Execution, {
          launch: () => Effect.succeed({ kind: 'submitted', threadId: 'owner' }),
          interrupt: () => Effect.void,
          sendStage: () => Effect.die('Incomplete implementation must not send a successor'),
          observe: (intent) =>
            Effect.succeed({
              kind: 'found',
              threadId: 'owner',
              status: 'completed',
              worktree: '/worker',
              branch: intent.branch,
              model: 'gpt-6.1-sol',
              run: { id: 'run', ordinal: 38, ordinalSource: 'provider', startedAt: 1000 },
            }),
          inspectStage: () =>
            Effect.succeed({
              runId: 'run',
              ordinal: 38,
              commit: base,
              stageIndex: 0,
              accepted: false,
            }),
        })
      );
      await Effect.runPromise(
        Effect.gen(function* () {
          const job = yield* Job;
          yield* job.start({ issue: 751, base, context: '' });
          yield* job.status();
        }).pipe(Effect.provide(JobLive.pipe(Layer.provide(dependencies))))
      );
      expect(await Effect.runPromise(store.readControl())).toMatchObject({
        manualRepair: { index: 0, threadId: 'owner', run: { id: 'run', ordinal: 38 } },
      });
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }
);

it(
  'distinguishes confirmed absence from unavailable detail for a journal-owned worker',
  drivenAdapterIntegrationTests,
  async () => {
    const directory = await mkdtemp(join(tmpdir(), 'factory-execution-inventory-'));
    initializeState(directory);
    let finishArchive: (() => void) | undefined;
    const host = await websocketProtocol((raw, send) => {
      const request = z
        .object({ _tag: z.string(), id: z.string().optional(), tag: z.string().optional() })
        .parse(raw);
      if (request._tag !== 'Request') return;
      if (request.tag === 'orchestration.subscribeShell') {
        send({
          _tag: 'Chunk',
          requestId: request.id,
          values: [
            {
              kind: 'snapshot',
              snapshot: {
                snapshotSequence: 10,
                threads: [
                  {
                    id: 'owner',
                    projectId: 'project',
                    title: 'Factory retained',
                    lineage: { parentThreadId: null },
                    status: 'completed',
                    latestRunId: 'run',
                    activeRunId: null,
                  },
                ],
                archivedThreads: [],
                projects: [],
              },
            },
            { kind: 'synchronized' },
          ],
        });
      } else if (request.tag === 'orchestration.getArchivedShellSnapshot') {
        finishArchive = () =>
          send({
            _tag: 'Exit',
            requestId: request.id,
            exit: { _tag: 'Success', value: { snapshotSequence: 10, threads: [], projects: [] } },
          });
      }
    });
    const observations = await t3Observations({
      origin: host.origin,
      checkpoints: sqliteObservationCheckpoints(directory),
      credential: async () => ({ token: 'controlled-observer', expiresAt: Date.now() + 86400000 }),
      report: () => undefined,
      run: Effect.runPromise,
    });
    const execution = t3Execution({
      readMainTip: () => Promise.reject(new Error('Unexpected read of main')),
      observations,
      binary: '/must-not-run-t3',
      project: directory,
      projectId: 'project',
    });
    const intent = {
      id: 'retained',
      issue: 819,
      issueUrl: 'https://github.com/rafaeltab/wallpaperdb/issues/819',
      base: 'a'.repeat(40),
      context: '',
      branch: 'factory/retained',
      createdAt: 0,
      expectedStage: 'implementation' as const,
    };
    const unrelated = { ...intent, id: 'unrelated', issue: 820 };
    try {
      await vi.waitFor(() => {
        expect(finishArchive).toBeDefined();
        expect(observations.list('project')).toEqual([
          { threadId: 'owner', title: 'Factory retained' },
        ]);
      });
      expect(await Effect.runPromise(execution.observe(unrelated))).toEqual({ kind: 'ambiguous' });
      finishArchive?.();
      await vi.waitFor(() => expect(observations.inventoryReady()).toBe(true));
      expect(await Effect.runPromise(execution.observe(unrelated))).toEqual({ kind: 'absent' });
      expect(await Effect.runPromise(execution.observe(intent))).toEqual({ kind: 'ambiguous' });
      expect(
        await Effect.runPromise(
          execution.observe(intent, {
            index: 0,
            stage: 'implementation',
            threadId: 'owner',
            previousRunId: null,
            commit: intent.base,
          })
        )
      ).toEqual({ kind: 'unverified', threadId: 'owner', status: 'unknown' });
    } finally {
      await observations.close();
      await host.close();
      await rm(directory, { recursive: true, force: true });
    }
  }
);

async function retainedWorkerDuringOutage(
  check: (fixture: {
    execution: Execution;
    intent: Intent;
    request: StageRequest;
    worktree: string;
  }) => Promise<void>,
  pendingBackgroundTasks: readonly unknown[] = []
) {
  const git = await protocol();
  const directory = await mkdtemp(join(tmpdir(), 'factory-retained-execution-'));
  initializeState(directory);
  const worktree = join(directory, 'worktree');
  execFileSync('git', [
    '-C',
    git.repository,
    'worktree',
    'add',
    '-b',
    'factory/retained',
    worktree,
    git.base,
  ]);
  const metadata = {
    id: 'owner',
    projectId: 'project',
    title: 'Factory retained',
    lineage: { parentThreadId: null },
    status: 'completed',
    latestRunId: 'run',
    activeRunId: null,
    blockedOnThreadWait: false,
    pendingBackgroundTasks,
    pullRequests: [],
  };
  const host = await websocketProtocol((raw, send) => {
    const request = z
      .object({ _tag: z.string(), id: z.string().optional(), tag: z.string().optional() })
      .parse(raw);
    if (request._tag !== 'Request') return;
    const reply = (values: unknown[]) => send({ _tag: 'Chunk', requestId: request.id, values });
    if (request.tag === 'orchestration.subscribeShell')
      reply([
        {
          kind: 'snapshot',
          snapshot: {
            snapshotSequence: 10,
            threads: [metadata],
            archivedThreads: [],
            projects: [],
          },
        },
        { kind: 'synchronized' },
      ]);
    else if (request.tag === 'orchestration.getArchivedShellSnapshot')
      send({
        _tag: 'Exit',
        requestId: request.id,
        exit: { _tag: 'Success', value: { snapshotSequence: 10, threads: [], projects: [] } },
      });
    else
      reply([
        {
          kind: 'snapshot',
          snapshotSequence: 10,
          projection: {
            thread: {
              ...metadata,
              modelSelection: { instanceId: 'codex', model: 'gpt-6.1-sol' },
              branch: 'factory/retained',
              worktreePath: worktree,
            },
            runs: [{ id: 'run', ordinal: 38, status: 'completed' }],
            attempts: [],
            runtimeRequests: [],
            providerThreads: [],
            messages: [],
            turnItems: [],
            visibleTurnItems: [],
          },
        },
        { kind: 'synchronized' },
      ]);
  });
  const observations = await t3Observations({
    origin: host.origin,
    checkpoints: sqliteObservationCheckpoints(directory),
    credential: async () => ({ token: 'controlled-observer', expiresAt: Date.now() + 86400000 }),
    report: () => undefined,
    run: Effect.runPromise,
  });
  const execution = t3Execution({
    readMainTip: () => Promise.reject(new Error('Unexpected read of main')),
    observations,
    binary: '/must-not-run-t3',
    project: git.repository,
    projectId: 'project',
    mcpEndpoint: 'http://must-not-call.invalid/mcp',
    mcpAuthorization: fileMcpAuthorization('/must-not-read-mcp-credential'),
  });
  const intent: Intent = {
    id: 'retained',
    issue: 819,
    issueUrl: 'https://github.com/rafaeltab/wallpaperdb/issues/819',
    base: git.base,
    context: '',
    branch: 'factory/retained',
    createdAt: 0,
    expectedStage: 'implementation',
  };
  try {
    await vi.waitFor(async () =>
      expect(await Effect.runPromise(execution.observe(intent))).toMatchObject({
        kind: 'found',
        threadId: 'owner',
        status: 'completed',
        worktree,
        run: { id: 'run', ordinal: 38 },
      })
    );
    await host.close();
    await vi.waitFor(() => expect(observations.inactive('owner', 'run')).toBe('busy'));
    const request: StageRequest = {
      index: 0,
      stage: 'implementation',
      threadId: 'owner',
      previousRunId: null,
      commit: git.base,
    };
    await check({ execution, intent, request, worktree });
  } finally {
    await observations.close();
    await host.close();
    await git.cleanup();
    await rm(directory, { recursive: true, force: true });
  }
}

it(
  'observes a retained owning execution during an outage without invoking a T3 process or releasing completion safeguards',
  drivenAdapterIntegrationTests,
  () =>
    retainedWorkerDuringOutage(async ({ execution, intent, request }) => {
      expect(await Effect.runPromise(execution.observe(intent))).toMatchObject({
        kind: 'found',
        threadId: 'owner',
      });
      expect(await Effect.runPromise(execution.inspectStage(intent, request))).toBeNull();
    })
);

it(
  'reports the background work a settled worker still owns without accepting its stage',
  drivenAdapterIntegrationTests,
  () =>
    retainedWorkerDuringOutage(
      async ({ execution, intent, request }) => {
        expect(await Effect.runPromise(execution.observe(intent))).toMatchObject({
          kind: 'found',
          status: 'completed',
          backgroundTasks: 1,
        });
        expect(await Effect.runPromise(execution.inspectStage(intent, request))).toBeNull();
      },
      [{ taskId: 'e2e', kind: 'command', awaited: true }]
    )
);

it(
  'reports no background work for a settled worker that owns none',
  drivenAdapterIntegrationTests,
  () =>
    retainedWorkerDuringOutage(async ({ execution, intent }) => {
      expect(await Effect.runPromise(execution.observe(intent))).not.toHaveProperty(
        'backgroundTasks'
      );
    })
);

it(
  'preserves the journal-owned lifecycle when execution settings are unavailable',
  drivenAdapterIntegrationTests,
  () =>
    retainedWorkerDuringOutage(async ({ execution, intent, request }) => {
      const withSettings: Intent = {
        ...intent,
        execution: { model: 'gpt-6.1-sol', effort: null, mode: null, permissionLevel: null },
      };
      await expect(Effect.runPromise(execution.observe(withSettings))).rejects.toMatchObject({
        _tag: 'Unavailable',
        operation: 'observe',
      });
      expect(await Effect.runPromise(execution.observe(withSettings, request))).toEqual({
        kind: 'unverified',
        threadId: 'owner',
        status: 'completed',
        run: { id: 'run', ordinal: 38 },
      });
    })
);

it(
  'preserves the journal-owned lifecycle when the owning worktree has detached HEAD',
  drivenAdapterIntegrationTests,
  () =>
    retainedWorkerDuringOutage(async ({ execution, intent, request, worktree }) => {
      execFileSync('git', ['-C', worktree, 'switch', '--detach', intent.base]);
      expect(await Effect.runPromise(execution.observe(intent))).toEqual({ kind: 'ambiguous' });
      expect(await Effect.runPromise(execution.observe(intent, request))).toEqual({
        kind: 'unverified',
        threadId: 'owner',
        status: 'completed',
        run: { id: 'run', ordinal: 38 },
      });
    })
);

it(
  'keeps an uncertain recovery launch reserved while observation is unavailable, without querying T3 or launching another worker',
  drivenAdapterIntegrationTests,
  async () => {
    const directory = await mkdtemp(join(tmpdir(), 'factory-retained-recovery-'));
    initializeState(directory);
    const host = await websocketProtocol(() => undefined);
    await host.close();
    const observations = await t3Observations({
      origin: host.origin,
      checkpoints: sqliteObservationCheckpoints(directory),
      credential: async () => ({ token: 'controlled-observer', expiresAt: Date.now() + 86400000 }),
      report: () => undefined,
      run: Effect.runPromise,
    });
    const operation = {
      id: 'retained-recovery',
      mode: 'managed-conflict' as const,
      number: 999,
      pr: 'https://github.com/rafaeltab/wallpaperdb/pull/999',
      oldHead: 'a'.repeat(40),
      parent: 'b'.repeat(40),
      onto: 'c'.repeat(40),
      context: 'Existing retained recovery',
    };
    const writes: string[] = [];
    const recovery = t3Restacker(
      { observations, binary: '/must-not-run-t3', project: directory, projectId: 'project' },
      operation,
      {
        read: async (name) => (name === 'launch.json' ? operation : null),
        write: async (name) => {
          writes.push(name);
          return false;
        },
      }
    );
    try {
      expect(await Effect.runPromise(recovery.resolve())).toMatchObject({
        bindingAvailable: false,
        progress: 'Recovery launch pending reconciliation',
      });
      expect(writes).toEqual([]);
    } finally {
      await observations.close();
      await rm(directory, { recursive: true, force: true });
    }
  }
);

it.each([1, 38])(
  'reuses an unsent recovery attempt at provider ordinal %i',
  drivenAdapterIntegrationTests,
  async (ordinal) => {
    const host = await protocol({ persistentT3Reads: true });
    const previous = process.env.FACTORY_FIXTURE;
    process.env.FACTORY_FIXTURE = host.configFile;
    const journal = new Map<string, unknown>([
      [
        'reconciliation-1.json',
        {
          index: 1,
          phase: 'resolve',
          kind: 'state',
          attempts: 1,
          migrated: false,
          threadId: 'restacker',
          runId: 'resolve-run',
          ordinal: 22,
          progress: 'Recovery reconciliation attempt 1 of 1',
        },
      ],
    ]);
    try {
      await host.save({
        restack: { outcome: 'SIMPLE', resolveRunCount: 22, resolveOrdinal: ordinal },
      });
      const recovery = t3Restacker(
        {
          ...host.mcp,
          binary: host.binary,
          project: host.repository,
          projectId: 'project-id',
          reconciliationLimit: 1,
        },
        {
          id: 'ace751',
          mode: 'managed-conflict',
          number: 999,
          pr: 'https://github.com/rafaeltab/wallpaperdb/pull/999',
          oldHead: host.base,
          parent: host.base,
          onto: host.base,
          context: '',
        },
        {
          read: async (name) => journal.get(name) ?? null,
          write: async (name, value) => {
            if (journal.has(name)) return false;
            journal.set(name, value);
            return true;
          },
        }
      );
      await Effect.runPromise(recovery.resolve());
      await Effect.runPromise(recovery.resolve());
      const sends = (await host.calls()).filter((call) => call.args[1] === 'send');
      expect(sends).toHaveLength(1);
      expect(sends[0]?.args[3]).toContain('Restack reconciliation ace751:1.');
    } finally {
      if (previous === undefined) delete process.env.FACTORY_FIXTURE;
      else process.env.FACTORY_FIXTURE = previous;
      await host.cleanup();
    }
  }
);

it.each(['missing', 'unexecutable', 'runtime-unavailable', 'unconfirmed'] as const)(
  'reconciles an exact CI repair launch after restarting the T3 observer (%s)',
  drivenAdapterIntegrationTests,
  async (kind) => {
    const host = await protocol();
    const previous = process.env.FACTORY_FIXTURE;
    process.env.FACTORY_FIXTURE = host.configFile;
    const directory = join(host.directory, 'state');
    initializeState(directory);
    const binary =
      kind === 'runtime-unavailable'
        ? async () => {
            throw new T3RuntimeUnavailable('state-missing', join(host.directory, 'state.json'));
          }
        : kind === 'unconfirmed'
          ? host.binary
          : join(host.directory, 'nonrunning-cli');
    const audit = 'Optional audit';
    let applyExclusionDuringPreparation = kind === 'unconfirmed';
    let ignored: string[] = [];
    let observation: Awaited<ReturnType<typeof t3Observations>> | undefined;
    const open = async () => {
      const current = await t3Observations({
        origin: host.mcpEnvironment.FACTORY_T3_OBSERVER_ORIGIN,
        checkpoints: sqliteObservationCheckpoints(directory),
        credential: async () => ({
          token: 'controlled-observer',
          expiresAt: Date.now() + 86400000,
        }),
        report: () => undefined,
        run: Effect.runPromise,
      });
      observation = current;
      await vi.waitFor(() => expect(current.inventoryReady()).toBe(true), { timeout: 5000 });
      return t3CiRepair({
        binary,
        project: host.repository,
        projectId: 'project-id',
        directory: join(directory, 'repair'),
        trustedBase: host.base,
        observations: current,
        readExecution: async () => {
          if (applyExclusionDuringPreparation) {
            ignored = [audit];
            applyExclusionDuringPreparation = false;
          }
          return undefined;
        },
        ignoredChecks: Effect.sync(() => ignored),
        policyUrl: () => undefined,
      });
    };
    const checks = ['E2E Tests'];
    const action = {
      id: 'repair',
      kind: 'ci-repair',
      reason: 'Failed CI',
      dependsOn: ['rebase'],
      pr: 42,
      head: host.base,
    } as const;
    const comparison = {
      pr: 42,
      url: 'https://github.com/rafaeltab/wallpaperdb/pull/42',
      branch: 'topic',
      head: host.base,
      target: 'new-base',
      previousTarget: 'old-base',
      previousHead: host.base,
      onto: host.base,
      previousChecks: [],
    };
    const run = (worker: ReturnType<typeof t3CiRepair>) =>
      worker.run(action, comparison, {
        allowLaunch: true,
        trustedHead: true,
        failingChecks: kind === 'unconfirmed' ? [...checks, audit] : checks,
        authorizeLaunch: () => Effect.succeed(true),
      });
    try {
      if (kind === 'unexecutable')
        await writeFile(join(host.directory, 'nonrunning-cli'), '#!/bin/sh\nexit 0\n', {
          mode: 0o600,
        });
      await host.save({ lost: true, parallel: true, overrides: { status: 'running' } });
      const first = await open();
      if (kind === 'unconfirmed') {
        expect(await Effect.runPromise(run(first))).toBe('parked');
        expect(await Effect.runPromise(Effect.flip(run(first)))).toMatchObject({
          operation: 'launch-ci-repair-worker',
        });
        await vi.waitFor(async () => expect(await Effect.runPromise(run(first))).toBe('pending'), {
          timeout: 5000,
        });
        // The launched worktree exists despite the lost CLI response.
        const starts = (await host.calls()).filter(
          (call) => call.binary === 't3' && call.args[1] === 'start'
        );
        expect(starts).toHaveLength(1);
        expect(starts[0]?.args[3]).toContain(
          `Assigned check names for this attempt: ${JSON.stringify(checks)}`
        );
        const git = (...args: string[]) =>
          execFileSync('git', ['-C', host.repository, ...args], { encoding: 'utf8' }).trim();
        const rewritten = git(
          '-c',
          'user.name=Test',
          '-c',
          'user.email=test@example.invalid',
          'commit-tree',
          git('rev-parse', `${host.base}^{tree}`),
          '-p',
          host.base,
          '-m',
          'repair'
        );
        const branch = git('for-each-ref', '--format=%(refname)', 'refs/heads/factory-ci-repair/');
        expect(branch).toMatch(/^refs\/heads\/factory-ci-repair\//);
        await vi.waitFor(async () =>
          expect(await Effect.runPromise(first.ownsHead(action, comparison, host.base))).toBe(
            'verified'
          )
        );
        expect(await Effect.runPromise(first.ownsHead(action, comparison, rewritten))).toBe(
          'pending'
        );
        git('update-ref', branch, rewritten, host.base);
        await vi.waitFor(async () =>
          expect(await Effect.runPromise(first.ownsHead(action, comparison, rewritten))).toBe(
            'verified'
          )
        );
        await host.save({ lost: true, parallel: true, overrides: { status: 'completed' } });
      } else {
        expect(await Effect.runPromise(run(first))).toEqual({
          kind: 'stopped',
          attemptedChecks: checks,
        });
      }

      await observation?.close();
      const reopened = await open();
      await vi.waitFor(
        async () =>
          expect(await Effect.runPromise(run(reopened))).toEqual({
            kind: 'stopped',
            attemptedChecks: checks,
          }),
        { timeout: 5000 }
      );
      const withoutCi = await Effect.runPromise(
        reopened.run(action, comparison, {
          allowLaunch: false,
          trustedHead: false,
          failingChecks: [],
          authorizeLaunch: () => Effect.succeed(false),
        })
      );
      expect(withoutCi).toEqual(
        kind === 'unconfirmed' ? { kind: 'stopped', attemptedChecks: checks } : 'parked'
      );
      if (kind === 'unconfirmed') {
        expect(
          (await host.calls()).filter((call) => call.binary === 't3' && call.args[1] === 'start')
        ).toHaveLength(1);
      }
    } finally {
      if (previous === undefined) delete process.env.FACTORY_FIXTURE;
      else process.env.FACTORY_FIXTURE = previous;
      await observation?.close();
      await host.cleanup();
    }
  }
);
