import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { Effect } from 'effect';
import { expect, it, vi } from 'vitest';
import { z } from 'zod';
import { fileMcpAuthorization, t3Execution, t3Observations } from '@wallpaperdb/factory-adapter-t3';
import { sqliteObservationCheckpoints } from '@wallpaperdb/factory-adapter-store';
import type { Execution, Intent, StageRequest } from '@wallpaperdb/factory-capabilities/job';
import { initializeState } from '@wallpaperdb/factory-platform';
import { protocol } from '@wallpaperdb/factory-test-fixtures';
import { websocketProtocol } from '@wallpaperdb/factory-test-fixtures';
import { drivenAdapterIntegrationTests } from '@wallpaperdb/factory-test-fixtures';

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
