import { mkdtemp, rm } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import promiseTimers from 'node:timers/promises';
import { Effect } from 'effect';
import { expect, it, onTestFinished, vi } from 'vitest';
import { z } from 'zod';
import { t3Observations } from '../src/adapters/t3/index.js';
import { sqliteObservationCheckpoints } from '../src/adapters/store/index.js';
import { initializeState } from '../src/platform/index.js';
import { websocketProtocol } from './fixtures/websocket.js';
import { drivenAdapterIntegrationTests } from './helpers/tags.js';

type ReplaySeed = {
  readonly runs: readonly object[];
  readonly latestRunId?: string | null;
  readonly attempts?: readonly object[];
  readonly turnItems?: readonly object[];
  readonly pullRequests?: readonly { url: string; watching: boolean }[];
};

async function withObservedReplay(
  seed: ReplaySeed,
  verify: (
    observer: Awaited<ReturnType<typeof t3Observations>>,
    push: (values: unknown[]) => void,
    pushShell: (sequence: number, title?: string) => void
  ) => Promise<void>
) {
  const directory = await mkdtemp(join(tmpdir(), 'factory-replay-observation-'));
  initializeState(directory);
  const thread = {
    id: 'owner',
    title: 'Owner',
    projectId: 'project',
    lineage: { parentThreadId: null },
    status: 'completed',
    latestRunId: seed.latestRunId === undefined ? 'stable' : seed.latestRunId,
    activeRunId: null,
    blockedOnThreadWait: false,
    pendingBackgroundTasks: [],
    pullRequests: seed.pullRequests ?? [],
  };
  let push!: (values: unknown[]) => void;
  let pushShell!: (values: unknown[]) => void;
  const host = await websocketProtocol((raw, send) => {
    const request = z
      .object({ _tag: z.string(), id: z.string().optional(), tag: z.string().optional() })
      .parse(raw);
    if (request._tag !== 'Request') return;
    const reply = (values: unknown[]) => send({ _tag: 'Chunk', requestId: request.id, values });
    if (request.tag === 'orchestration.getArchivedShellSnapshot') {
      send({
        _tag: 'Exit',
        requestId: request.id,
        exit: { _tag: 'Success', value: { snapshotSequence: 10, threads: [], projects: [] } },
      });
    } else if (request.tag === 'orchestration.subscribeShell') {
      pushShell = reply;
      reply([
        {
          kind: 'snapshot',
          snapshot: { snapshotSequence: 10, threads: [thread], archivedThreads: [], projects: [] },
        },
        { kind: 'synchronized' },
      ]);
    } else if (request.tag === 'orchestration.subscribeThread') {
      push = reply;
      reply([
        {
          kind: 'snapshot',
          snapshotSequence: 10,
          projection: {
            thread: {
              ...thread,
              branch: null,
              worktreePath: null,
              modelSelection: { instanceId: 'codex', model: 'gpt-6.1-sol' },
            },
            runs: seed.runs,
            attempts: seed.attempts ?? [],
            runtimeRequests: [],
            providerThreads: [],
            messages: [],
            turnItems: seed.turnItems ?? [],
          },
        },
        { kind: 'synchronized' },
      ]);
    } else throw new Error('Unexpected protocol request');
  });
  const observer = await t3Observations({
    origin: host.origin,
    checkpoints: sqliteObservationCheckpoints(directory),
    credential: async () => ({ token: 'controlled-observer', expiresAt: Date.now() + 86400000 }),
    report: () => undefined,
    run: Effect.runPromise,
  });
  try {
    observer.retain('owner');
    await verify(
      observer,
      (values) => push(values),
      (sequence, title = thread.title) =>
        pushShell([{ kind: 'thread.updated', sequence, thread: { ...thread, title } }])
    );
  } finally {
    await observer.close();
    await host.close();
    await rm(directory, { recursive: true, force: true });
  }
}

const replayEvent = (sequence: number, type: string, payload: unknown) => ({
  kind: 'event',
  sequence,
  event: { threadId: 'owner', type, payload },
});

it(
  'uses the highest-ordinal active run for status while retaining the latest run identity',
  drivenAdapterIntegrationTests,
  async () => {
    await withObservedReplay(
      {
        runs: [
          { id: 'older-active', ordinal: 1, status: 'running' },
          { id: 'stable', ordinal: 4, status: 'completed' },
          { id: 'newer-active', ordinal: 3, status: 'waiting' },
          { id: 'older-finished', ordinal: 2, status: 'failed' },
        ],
      },
      async (observer) => {
        await vi.waitFor(() =>
          expect(observer.activity('owner').thread).toMatchObject({
            latestRunId: 'stable',
            latestRunOrdinal: 4,
            activeRunId: 'newer-active',
            status: 'waiting',
          })
        );
      }
    );
  }
);

it(
  'reports idle status and no run identity for a thread with no runs',
  drivenAdapterIntegrationTests,
  async () => {
    await withObservedReplay({ runs: [], latestRunId: null }, async (observer) => {
      await vi.waitFor(() =>
        expect(observer.activity('owner').thread).toMatchObject({
          latestRunId: null,
          latestRunOrdinal: null,
          activeRunId: null,
          status: 'idle',
        })
      );
    });
  }
);

it(
  'uses the replacement thread details and retains shell authority on metadata updates',
  drivenAdapterIntegrationTests,
  async () => {
    const linked = { url: 'https://github.com/rafaeltab/wallpaperdb/pull/42', watching: false };
    await withObservedReplay(
      { runs: [{ id: 'stable', ordinal: 1, status: 'completed' }], pullRequests: [linked] },
      async (observer, push) => {
        await vi.waitFor(() =>
          expect(observer.activity('owner').thread.pullRequests).toEqual([linked])
        );
        push([
          replayEvent(11, 'thread.metadata-updated', {
            id: 'owner',
            title: 'Renamed owner',
            projectId: 'project',
            lineage: { parentThreadId: null },
            branch: null,
            worktreePath: null,
            modelSelection: { instanceId: 'codex', model: 'gpt-6.1-sol' },
            blockedOnThreadWait: true,
          }),
        ]);
        await vi.waitFor(() =>
          expect(observer.activity('owner').thread).toMatchObject({
            title: 'Renamed owner',
            blockedOnThreadWait: false,
            pullRequests: undefined,
          })
        );
      }
    );
  }
);

it(
  'does not hide timeline items until a run is rolled back',
  drivenAdapterIntegrationTests,
  async () => {
    await withObservedReplay(
      {
        runs: [{ id: 'stable', ordinal: 1, status: 'completed' }],
        turnItems: [
          {
            id: 'output',
            threadId: 'owner',
            runId: 'stable',
            ordinal: 1,
            type: 'assistant_message',
            status: 'completed',
          },
        ],
      },
      async (observer, push, pushShell) => {
        const observation = () => observer.inactive('owner', 'stable');
        const timeline = () => observer.activity('owner').items.map(({ itemId }) => itemId);
        await vi.waitFor(() => expect(observation()).toBe('idle'));
        expect(timeline()).toEqual(['output']);

        push([replayEvent(11, 'checkpoint.rollback-requested', { checkpointId: 'checkpoint' })]);
        await vi.waitFor(() => expect(observation()).toBe('busy'));
        pushShell(11);
        await vi.waitFor(() => expect(observation()).toBe('idle'));
        expect(timeline()).toEqual(['output']);

        push([replayEvent(12, 'run.updated', { id: 'stable', ordinal: 1, status: 'rolled_back' })]);
        await vi.waitFor(() => expect(timeline()).toEqual([]));
      }
    );
  }
);

it(
  'keeps a completed thread busy until its streamed runtime request resolves',
  drivenAdapterIntegrationTests,
  async () => {
    await withObservedReplay(
      { runs: [{ id: 'stable', ordinal: 1, status: 'completed' }] },
      async (observer, push, pushShell) => {
        await vi.waitFor(() => expect(observer.inactive('owner', 'stable')).toBe('idle'));
        expect(observer.activity('owner').thread.pendingRequestCount).toBe(0);

        const request = { id: 'request-1', status: 'pending' };
        const currentTitle = 'Owner with fresh shell metadata';
        pushShell(11, currentTitle);
        await vi.waitFor(() =>
          expect(observer.list('project')).toEqual([{ threadId: 'owner', title: currentTitle }])
        );
        push([replayEvent(11, 'runtime-request.updated', request)]);
        await vi.waitFor(() => {
          expect(observer.activity('owner').thread.pendingRequestCount).toBe(1);
          expect(observer.inactive('owner', 'stable')).toBe('busy');
        });

        push([replayEvent(12, 'runtime-request.updated', { ...request, status: 'resolved' })]);
        pushShell(12);
        await vi.waitFor(() => {
          expect(observer.activity('owner').thread.pendingRequestCount).toBe(0);
          expect(observer.inactive('owner', 'stable')).toBe('idle');
        });
      }
    );
  }
);

it(
  'filters rolled back, cancelled and superseded timeline items through streamed observations',
  drivenAdapterIntegrationTests,
  async () => {
    const run = (id: string, ordinal: number) => ({ id, ordinal, status: 'completed' });
    const item = (id: string, runId: string, ordinal: number, type: string) => ({
      id,
      threadId: 'owner',
      runId,
      ordinal,
      type,
      status: 'completed',
    });
    await withObservedReplay(
      {
        runs: [
          run('rollback', 1),
          { ...run('queued', 2), status: 'queued' },
          run('hidden', 3),
          run('explicit', 4),
          run('stable', 5),
        ],
        attempts: ['hidden', 'explicit'].map((runId) => ({
          id: `${runId}-attempt`,
          runId,
          rootNodeId: `${runId}-node`,
          status: 'superseded',
        })),
        turnItems: [
          item('survives', 'stable', 5, 'assistant_message'),
          { ...item('superseded', 'hidden', 2, 'run_interrupt_result'), nodeId: 'hidden-node' },
          {
            ...item('explicit-result', 'explicit', 4, 'run_interrupt_result'),
            nodeId: 'explicit-node',
          },
          item('request', 'explicit', 3, 'run_interrupt_request'),
          { ...item('queued-user', 'queued', 1, 'user_message'), inputIntent: 'queued_turn' },
          item('rolled-back-output', 'rollback', 0, 'assistant_message'),
        ],
      },
      async (observer, push) => {
        const ids = () => observer.activity('owner').items.map(({ itemId }) => itemId);
        await vi.waitFor(() =>
          expect(ids()).toEqual([
            'rolled-back-output',
            'queued-user',
            'request',
            'explicit-result',
            'survives',
          ])
        );
        push([
          replayEvent(11, 'run.updated', { ...run('rollback', 1), status: 'rolled_back' }),
          replayEvent(12, 'run.updated', { ...run('queued', 2), status: 'cancelled' }),
        ]);
        await vi.waitFor(() => expect(ids()).toEqual(['request', 'explicit-result', 'survives']));
      }
    );
  }
);

it(
  'updates a streamed PR link by URL without replacing the other link',
  drivenAdapterIntegrationTests,
  async () => {
    const linked = { url: 'https://github.com/rafaeltab/wallpaperdb/pull/42', watching: true };
    const retained = { url: 'https://github.com/rafaeltab/wallpaperdb/pull/43', watching: true };
    await withObservedReplay(
      {
        runs: [{ id: 'stable', ordinal: 1, status: 'completed' }],
        pullRequests: [linked, retained],
      },
      async (observer, push) => {
        const links = () => observer.activity('owner').thread.pullRequests;
        await vi.waitFor(() => expect(links()).toEqual([linked, retained]));
        const updated = { ...linked, watching: false };
        push([replayEvent(11, 'thread.pull-request-link-updated', updated)]);
        await vi.waitFor(() => {
          const current = links();
          expect(current).toHaveLength(2);
          expect(current).toEqual(expect.arrayContaining([retained, updated]));
        });
      }
    );
  }
);

it.each([
  'complete',
  'stale recovery',
  'bounded recovery',
  'mismatched recovery',
  'failed recovery',
])(
  'resumes applied facts and recovers persistently bounded history: %s',
  drivenAdapterIntegrationTests,
  async (scenario) => {
    const directory = await mkdtemp(join(tmpdir(), 'factory-replay-'));
    initializeState(directory);
    const row = {
      id: 'owner',
      projectId: 'project',
      title: 'Owner',
      lineage: { parentThreadId: null },
      status: 'completed',
      latestRunId: 'run',
      activeRunId: null,
      blockedOnThreadWait: false,
      pendingBackgroundTasks: [],
      pullRequests: [],
    };
    const activity = (status: string) => ({
      id: 'historical',
      threadId: 'owner',
      runId: 'run',
      type: 'command_execution',
      ordinal: 0,
      status,
    });
    const snapshot = (sequence: number, status: string) => ({
      kind: 'snapshot',
      snapshotSequence: sequence,
      projection: {
        thread: {
          ...row,
          modelSelection: { instanceId: 'codex', model: 'gpt-6.1-sol' },
          branch: null,
          worktreePath: null,
        },
        runs: [{ id: 'run', ordinal: 1, status: 'completed', startedAt: '2026-11-19T13:00:00Z' }],
        attempts: [],
        runtimeRequests: [],
        providerThreads: [],
        messages: [],
        turnItems: [activity(status)],
      },
    });
    const event = (sequence: number, status: string) => ({
      kind: 'event',
      sequence,
      event: { type: 'turn-item.updated', threadId: 'owner', payload: activity(status) },
    });
    const positions: (number | undefined)[] = [];
    const boundedNegotiation: (boolean | undefined)[] = [];
    let metadataSequence = 10;
    let push!: (values: unknown[]) => void;
    let inventory!: (values: unknown[]) => void;
    let fallback = false;
    let bounded = false;
    let complete: (() => void) | undefined;
    const historyRequests: string[] = [];
    let responses = 0;
    const host = await websocketProtocol(
      (raw, send) => {
        const request = z
          .object({
            _tag: z.string(),
            id: z.string().optional(),
            tag: z.string().optional(),
            payload: z
              .object({
                threadId: z.string().optional(),
                afterSequence: z.number().optional(),
                acceptBoundedSnapshot: z.boolean().optional(),
              })
              .optional(),
          })
          .parse(raw);
        if (request._tag !== 'Request') return;
        const reply = (values: unknown[]) => send({ _tag: 'Chunk', requestId: request.id, values });
        if (request.tag === 'orchestration.getArchivedShellSnapshot')
          send({
            _tag: 'Exit',
            requestId: request.id,
            exit: { _tag: 'Success', value: { snapshotSequence: metadataSequence, threads: [] } },
          });
        else if (request.tag === 'orchestration.subscribeShell') {
          inventory = reply;
          reply([
            {
              kind: 'snapshot',
              snapshot: {
                snapshotSequence: metadataSequence,
                threads: [row],
                archivedThreads: [],
                projects: [],
              },
            },
            { kind: 'synchronized' },
          ]);
        } else if (request.tag === 'orchestration.subscribeThread') {
          positions.push(request.payload?.afterSequence);
          boundedNegotiation.push(request.payload?.acceptBoundedSnapshot);
          push = reply;
          if (fallback && !bounded) {
            bounded = true;
            reply([
              {
                ...snapshot(25, 'completed'),
                projection: {
                  ...snapshot(25, 'completed').projection,
                  turnItems: [{ ...activity('completed'), id: 'recent', ordinal: 1 }],
                },
                hasMoreHistory: true,
              },
            ]);
          } else if (fallback) {
            if (request.payload?.afterSequence === 25) reply([{ kind: 'synchronized' }]);
            else
              reply([
                {
                  ...snapshot(25, 'completed'),
                  projection: {
                    ...snapshot(25, 'completed').projection,
                    turnItems: [{ ...activity('completed'), id: 'recent', ordinal: 1 }],
                  },
                  hasMoreHistory: true,
                },
              ]);
          } else if (request.payload?.afterSequence === 10)
            reply([event(10, 'pending'), event(15, 'completed'), event(15, 'pending')]);
          else reply([snapshot(10, 'pending'), { kind: 'synchronized' }]);
        } else throw new Error('Unexpected protocol request');
      },
      (request, response) => {
        historyRequests.push(request.url ?? '');
        expect(request.url).toBe('/api/orchestration/threads/owner');
        expect(request.headers.authorization).toBe('Bearer controlled-observer');
        expect(request.headers['x-t3-orchestration-protocol']).toBe('2');
        complete = () => {
          responses++;
          if (responses === 1 && scenario === 'failed recovery') {
            response.writeHead(503);
            response.end('temporarily unavailable');
            return;
          }
          response.writeHead(200, { 'content-type': 'application/json' });
          response.end(
            JSON.stringify({
              ...snapshot(25, 'pending'),
              ...(responses === 1 && scenario === 'stale recovery' ? { snapshotSequence: 24 } : {}),
              ...(responses === 1 && scenario === 'bounded recovery'
                ? { hasMoreHistory: true }
                : {}),
              projection: {
                ...snapshot(25, 'pending').projection,
                ...(responses === 1 && scenario === 'mismatched recovery'
                  ? { thread: { ...snapshot(25, 'pending').projection.thread, id: 'unrelated' } }
                  : {}),
                turnItems: [
                  activity('pending'),
                  { ...activity('completed'), id: 'recent', ordinal: 1 },
                ],
              },
            })
          );
        };
      }
    );
    const configuration = {
      origin: host.origin,
      checkpoints: sqliteObservationCheckpoints(directory),
      credential: async () => ({ token: 'controlled-observer', expiresAt: Date.now() + 86400000 }),
      report: () => undefined,
      run: Effect.runPromise,
    };
    let observer = await t3Observations(configuration);
    try {
      observer.retain('owner');
      await vi.waitFor(() =>
        expect(observer.activity('owner').items).toMatchObject([{ status: 'pending' }])
      );
      expect(observer.activity('owner')).toMatchObject({
        recentRuns: [{ runId: 'run', startedAt: '2026-11-19T13:00:00Z' }],
      });
      await observer.close();
      metadataSequence = 15;
      observer = await t3Observations(configuration);
      observer.retain('owner');
      await vi.waitFor(() =>
        expect(observer.activity('owner').items).toMatchObject([{ status: 'completed' }])
      );
      expect(positions).toEqual([undefined, 10]);
      expect(boundedNegotiation).toEqual([true, true]);
      expect(observer.activity('owner').items).toHaveLength(1);
      expect(observer.inactive('owner', 'run')).toBe('busy');
      push([{ kind: 'synchronized' }]);
      await vi.waitFor(() => expect(observer.inactive('owner', 'run')).toBe('idle'));
      const delay = promiseTimers.setTimeout;
      // Shorten reconnect waits after the live stream has synchronized.
      const timers = vi
        .spyOn(promiseTimers, 'setTimeout')
        .mockImplementation((ms, value, options) =>
          // biome-ignore lint/plugin/noTestSetTimeout: delegates spied node:timers/promises setTimeout with shortened reconnect delay
          delay(ms === 1000 && positions.at(-1) !== 25 ? 25 : ms, value, options)
        );
      syncBuiltinESMExports();
      onTestFinished(() => {
        timers.mockRestore();
        syncBuiltinESMExports();
      });
      fallback = true;
      push([
        {
          kind: 'event',
          sequence: 20,
          event: { type: 'unsupported.future-event', threadId: 'owner', payload: {} },
        },
      ]);
      await vi.waitFor(() => expect(complete).toBeTypeOf('function'), { timeout: 5000 });
      expect(positions.slice(2)).toEqual([undefined]);
      expect(historyRequests).toEqual(['/api/orchestration/threads/owner']);
      expect(observer.inactive('owner', 'run')).toBe('busy');
      complete?.();
      const attempts = scenario === 'complete' ? 1 : 2;
      if (attempts === 2) {
        await vi.waitFor(() => expect(historyRequests).toHaveLength(2), { timeout: 4000 });
        expect(observer.inactive('owner', 'run')).toBe('busy');
        expect(observer.activity('owner').items).toMatchObject([
          { itemId: 'historical', status: 'completed' },
        ]);
        complete?.();
      }
      inventory([{ kind: 'thread.updated', sequence: 25, thread: row }]);
      await vi.waitFor(
        () =>
          expect(positions.slice(2)).toEqual([
            ...Array.from({ length: attempts }, () => undefined),
            25,
          ]),
        { timeout: 3000 }
      );
      expect(observer.activity('owner').items).toMatchObject([
        { itemId: 'historical', status: 'pending' },
        { itemId: 'recent', status: 'completed' },
      ]);
      expect(observer.inactive('owner', 'run')).toBe('busy');
      push([event(30, 'completed')]);
      inventory([{ kind: 'thread.updated', sequence: 30, thread: row }]);
      await vi.waitFor(() => expect(observer.inactive('owner', 'run')).toBe('idle'));
      expect(observer.activity('owner').items).toHaveLength(2);
      expect(positions.slice(2)).toEqual([
        ...Array.from({ length: attempts }, () => undefined),
        25,
      ]);
      expect(historyRequests).toHaveLength(attempts);
    } finally {
      await observer.close();
      await host.close();
      await rm(directory, { recursive: true, force: true });
    }
  }
);
