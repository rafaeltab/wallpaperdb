import { mkdtemp, rm } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import promiseTimers from 'node:timers/promises';
import { Deferred, Effect } from 'effect';
import { expect, it, onTestFinished, vi } from 'vitest';
import { z } from 'zod';
import { fileStore, sqliteObservationCheckpoints } from '../src/adapters/store/index.js';
import { ObservationUnknown, t3Observations } from '../src/adapters/t3/index.js';
import { Unavailable } from '../src/capabilities/job/index.js';
import { initializeState } from '../src/platform/index.js';
import { websocketProtocol } from './fixtures/websocket.js';
import { drivenAdapterIntegrationTests } from './helpers/tags.js';

it(
  'replays a rejected shell checkpoint from the committed cursor before restoring readiness',
  drivenAdapterIntegrationTests,
  async () => {
    const directory = await mkdtemp(join(tmpdir(), 'factory-shell-checkpoint-retry-'));
    onTestFinished(() => rm(directory, { recursive: true, force: true }));
    initializeState(directory);
    const owner = {
      id: 'owner',
      projectId: 'project',
      title: 'Original owner',
      lineage: { parentThreadId: null },
      status: 'completed',
      latestRunId: 'run',
      activeRunId: null,
    };
    const cursors: (number | undefined)[] = [];
    let sendShell: ((values: unknown[]) => void) | undefined;
    const host = await websocketProtocol((raw, send) => {
      const request = z
        .object({
          _tag: z.string(),
          id: z.string().optional(),
          tag: z.string().optional(),
          payload: z.object({ afterSequence: z.number().optional() }).optional(),
        })
        .parse(raw);
      if (request._tag !== 'Request') return;
      if (request.tag === 'orchestration.subscribeShell') {
        cursors.push(request.payload?.afterSequence);
        const reply = (values: unknown[]) => send({ _tag: 'Chunk', requestId: request.id, values });
        sendShell = reply;
        if (cursors.length === 1)
          reply([
            {
              kind: 'snapshot',
              snapshot: { snapshotSequence: 10, threads: [owner], archivedThreads: [] },
            },
            { kind: 'synchronized' },
          ]);
      } else if (request.tag === 'orchestration.getArchivedShellSnapshot') {
        send({
          _tag: 'Exit',
          requestId: request.id,
          exit: { _tag: 'Success', value: { snapshotSequence: 10, threads: [] } },
        });
      }
    });
    onTestFinished(host.close);
    const store = sqliteObservationCheckpoints(directory);
    const inventory = `t3:${host.origin}:inventory`;
    const firstUpdatePublication = Effect.runSync(Deferred.make<boolean>());
    let publicationStarted = false;
    const config = {
      origin: host.origin,
      credential: async () => ({ token: 'controlled-observer', expiresAt: Date.now() + 86400000 }),
      report: () => undefined,
      run: Effect.runPromise,
    };
    const observer = await t3Observations({
      ...config,
      checkpoints: {
        ...store,
        publish: (key, revision, update) => {
          if (key === inventory && update.sequence === 20 && !publicationStarted) {
            publicationStarted = true;
            return Deferred.await(firstUpdatePublication);
          }
          return store.publish(key, revision, update);
        },
      },
    });
    onTestFinished(async () => {
      Effect.runSync(Deferred.succeed(firstUpdatePublication, false));
      await observer.close();
    });
    const readInventory = () => Effect.runPromise(store.read(inventory));
    const update = {
      kind: 'thread.updated',
      sequence: 20,
      thread: { ...owner, title: 'Replayed owner' },
    };
    await vi.waitFor(() => expect(observer.inventoryReady()).toBe(true));
    const committed = await readInventory();
    expect(committed).toMatchObject({ sequence: 10, revision: 1 });
    expect(observer.list('project')).toEqual([{ threadId: 'owner', title: 'Original owner' }]);

    sendShell?.([update]);
    await vi.waitFor(() => expect(publicationStarted).toBe(true));
    expect(observer.inventoryReady()).toBe(true);
    expect(observer.list('project')).toEqual([{ threadId: 'owner', title: 'Original owner' }]);
    Effect.runSync(Deferred.succeed(firstUpdatePublication, false));

    await vi.waitFor(() => expect(cursors).toEqual([undefined, 10]), { timeout: 5000 });
    expect(observer.inventoryReady()).toBe(false);
    expect(observer.list('project')).toEqual([{ threadId: 'owner', title: 'Original owner' }]);
    expect(await readInventory()).toEqual(committed);

    sendShell?.([update]);
    await vi.waitFor(() =>
      expect(observer.list('project')).toEqual([{ threadId: 'owner', title: 'Replayed owner' }])
    );
    expect(observer.inventoryReady()).toBe(false);
    const replayed = await readInventory();
    expect(replayed).toMatchObject({ sequence: 20, revision: 2 });

    sendShell?.([{ kind: 'synchronized' }]);
    await vi.waitFor(() => expect(observer.inventoryReady()).toBe(true));
    expect(await readInventory()).toEqual(replayed);

    await observer.close();
    const reopened = await t3Observations({ ...config, checkpoints: store });
    onTestFinished(reopened.close);
    expect(reopened.list('project')).toEqual([{ threadId: 'owner', title: 'Replayed owner' }]);
  }
);

it.each(['thread:owner', 'archive'])(
  'retries failed %s checkpoint initialization without restarting the observer',
  drivenAdapterIntegrationTests,
  async (stream) => {
    const directory = await mkdtemp(join(tmpdir(), 'factory-checkpoint-retry-'));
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
    const positions: (number | undefined)[] = [];
    const host = await websocketProtocol((raw, send) => {
      const request = z
        .object({
          _tag: z.string(),
          id: z.string().optional(),
          tag: z.string().optional(),
          payload: z.object({ afterSequence: z.number().optional() }).optional(),
        })
        .parse(raw);
      if (request._tag !== 'Request') return;
      const reply = (values: unknown[]) => send({ _tag: 'Chunk', requestId: request.id, values });
      if (request.tag === 'orchestration.subscribeShell') {
        reply([
          {
            kind: 'snapshot',
            snapshot: { snapshotSequence: 10, threads: [row], archivedThreads: [], projects: [] },
          },
          { kind: 'synchronized' },
        ]);
      } else if (request.tag === 'orchestration.getArchivedShellSnapshot') {
        send({
          _tag: 'Exit',
          requestId: request.id,
          exit: { _tag: 'Success', value: { snapshotSequence: 10, threads: [] } },
        });
      } else {
        positions.push(request.payload?.afterSequence);
        reply([
          {
            kind: 'snapshot',
            snapshotSequence: 10,
            projection: {
              thread: {
                ...row,
                modelSelection: { instanceId: 'codex', model: 'gpt-6.1-sol' },
                branch: null,
                worktreePath: null,
              },
              runs: [{ id: 'run', ordinal: 1, status: 'completed' }],
              attempts: [],
              runtimeRequests: [],
              providerThreads: [],
              messages: [],
              turnItems: [],
            },
          },
          { kind: 'synchronized' },
        ]);
      }
    });
    const store = sqliteObservationCheckpoints(directory);
    const config = {
      origin: host.origin,
      checkpoints: store,
      credential: async () => ({ token: 'controlled-observer', expiresAt: Date.now() + 86400000 }),
      report: () => undefined,
      run: Effect.runPromise,
    };
    const first = await t3Observations(config);
    let recovering: Awaited<ReturnType<typeof t3Observations>> | undefined;
    let cancelled: Awaited<ReturnType<typeof t3Observations>> | undefined;
    let released = false;
    let attempts = 0;
    const checkpoints = {
      ...store,
      read: (key: string) =>
        Effect.suspend(() => {
          if (key.endsWith(`:${stream}`) && !released) {
            attempts++;
            return Effect.fail(
              new Unavailable({
                operation: 'controlled-checkpoint-read',
                cause: new Error('Controlled transient storage failure'),
              })
            );
          }
          return store.read(key);
        }),
    };
    try {
      first.retain('owner');
      await vi.waitFor(() => expect(first.inactive('owner', 'run')).toBe('idle'));
      await first.close();
      let releaseSecondRetry!: () => void;
      const secondRetry = new Promise<void>((resolve) => {
        releaseSecondRetry = resolve;
      });
      const delay = promiseTimers.setTimeout;
      const timers = vi.spyOn(promiseTimers, 'setTimeout');
      syncBuiltinESMExports();
      try {
        let retryCall = -1;
        const reportRetry = (error: unknown, gateRecovery = false) => {
          if (!(error instanceof Unavailable) || error.operation !== 'controlled-checkpoint-read')
            return;
          // Checkpoint restoration schedules a retry immediately after reporting its read failure.
          retryCall = timers.mock.calls.length;
          if (gateRecovery) {
            const ready = attempts === 1 ? Promise.resolve() : secondRetry;
            timers.mockImplementationOnce((_ms, value, options) =>
              // biome-ignore lint/plugin/noTestSetTimeout: delegates spied node:timers/promises setTimeout during retry-gating test
              ready.then(() => delay(0, value, options))
            );
          }
        };
        const gateRecovery = stream === 'thread:owner';
        recovering = await t3Observations({
          ...config,
          checkpoints,
          report: (error) => reportRetry(error, gateRecovery),
        });
        const observer = recovering;
        observer.retain('owner');
        await vi.waitFor(
          () => {
            expect(attempts).toBeGreaterThanOrEqual(2);
            if (gateRecovery) {
              expect(timers.mock.calls[retryCall]?.[0]).toBe(1000);
              expect(timers.mock.settledResults[retryCall]?.type).toBe('incomplete');
            }
          },
          { timeout: 3500 }
        );
        expect(observer.inactive('owner', 'run')).toBe('busy');
        if (stream === 'archive') expect(observer.inventoryReady()).toBe(false);
        released = true;
        releaseSecondRetry();
        await vi.waitFor(() => expect(observer.inactive('owner', 'run')).toBe('idle'), {
          timeout: 3500,
        });
        expect(positions.at(-1)).toBe(10);
        await observer.close();

        released = false;
        attempts = 0;
        retryCall = -1;
        cancelled = await t3Observations({ ...config, checkpoints, report: reportRetry });
        cancelled.retain('owner');
        await vi.waitFor(() => {
          expect(attempts).toBeGreaterThanOrEqual(1);
          expect(timers.mock.calls[retryCall]?.[2]?.signal?.aborted).toBe(false);
        });
        const pendingRetry = timers.mock.results[retryCall]?.value;
        const stoppedAttempts = attempts;
        await cancelled.close();
        await expect(pendingRetry).rejects.toMatchObject({ name: 'AbortError' });
        expect(attempts).toBe(stoppedAttempts);
      } finally {
        timers.mockRestore();
        syncBuiltinESMExports();
        releaseSecondRetry();
      }
    } finally {
      await first.close();
      await recovering?.close();
      await cancelled?.close();
      await host.close();
      await rm(directory, { recursive: true, force: true });
    }
  }
);

it.each(['invalid bytes', 'missing entities'])(
  'recovers metadata with %s without erasing an execution claim or resuming from unusable state',
  drivenAdapterIntegrationTests,
  async (fault) => {
    const directory = await mkdtemp(join(tmpdir(), 'factory-cache-recovery-'));
    initializeState(directory);
    let hold = false;
    let release: (() => void) | undefined;
    let resumedFrom: unknown = 'not requested';
    const host = await websocketProtocol((raw, send) => {
      const request = z
        .object({
          _tag: z.string(),
          id: z.string().optional(),
          tag: z.string().optional(),
          payload: z.object({ afterSequence: z.number().optional() }).optional(),
        })
        .parse(raw);
      if (request._tag !== 'Request') return;
      if (request.tag === 'orchestration.getArchivedShellSnapshot')
        send({
          _tag: 'Exit',
          requestId: request.id,
          exit: { _tag: 'Success', value: { snapshotSequence: 10, threads: [] } },
        });
      else if (request.tag === 'orchestration.subscribeShell') {
        const reply = () =>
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
                      id: 'unrelated',
                      projectId: 'project',
                      title: 'Unrelated',
                      lineage: { parentThreadId: null },
                      status: 'idle',
                      latestRunId: null,
                      activeRunId: null,
                      blockedOnThreadWait: false,
                      pendingBackgroundTasks: [],
                      pullRequests: [],
                    },
                  ],
                  archivedThreads: [],
                  projects: [],
                },
              },
              { kind: 'synchronized' },
            ],
          });
        if (hold) {
          resumedFrom = request.payload?.afterSequence;
          release = reply;
        } else reply();
      } else throw new Error('No conversation reads are needed for metadata recovery');
    });
    const store = sqliteObservationCheckpoints(directory);
    let inventory: string | undefined;
    const configuration = {
      origin: host.origin,
      checkpoints: {
        read: store.read,
        publish: (
          stream: string,
          revision: number,
          update: Parameters<typeof store.publish>[2]
        ) => {
          if (stream.endsWith(':inventory')) inventory = stream;
          return store.publish(stream, revision, update);
        },
      },
      credential: async () => ({ token: 'controlled-observer', expiresAt: Date.now() + 86400000 }),
      report: () => undefined,
      run: Effect.runPromise,
    };
    const claim = fileStore(directory);
    const intent = {
      id: 'existing-claim',
      issue: 819,
      issueUrl: 'https://github.com/rafaeltab/wallpaperdb/issues/819',
      base: 'a'.repeat(40),
      branch: 'factory/existing',
      context: '',
      createdAt: 0,
      expectedStage: 'implementation' as const,
    };
    await Effect.runPromise(claim.reserve(intent));
    expect(await Effect.runPromise(claim.claimLaunch())).toBe(true);
    const first = await t3Observations(configuration);
    let second: Awaited<ReturnType<typeof t3Observations>> | undefined;
    try {
      await vi.waitFor(() => expect(first.inventoryReady()).toBe(true));
      await first.close();
      if (!inventory) throw new Error('Missing inventory checkpoint');
      const before = await Effect.runPromise(store.read(inventory));
      if (!before) throw new Error('Missing applied inventory');
      await Effect.runPromise(
        store.publish(inventory, before.revision, {
          sequence: before.sequence,
          value: fault === 'invalid bytes' ? 'invalid cached bytes' : before.value,
          replaceEntities: true,
        })
      );
      hold = true;
      second = await t3Observations(configuration);
      await vi.waitFor(() => expect(release).toBeTypeOf('function'));
      expect(resumedFrom).toBeUndefined();
      expect(second.inventoryReady()).toBe(false);
      release?.();
      const recovering = second;
      await vi.waitFor(() => expect(recovering.inventoryReady()).toBe(true));
      expect(await Effect.runPromise(claim.read())).toEqual(intent);
      expect(await Effect.runPromise(claim.claimLaunch())).toBe(false);
    } finally {
      await first.close();
      await second?.close();
      await host.close();
      await rm(directory, { recursive: true, force: true });
    }
  }
);

it.each(['legacy inline', 'unknown collection'] as const)(
  'restores managed thread observations from a %s checkpoint',
  drivenAdapterIntegrationTests,
  async (format) => {
    const directory = await mkdtemp(join(tmpdir(), 'factory-thread-checkpoint-'));
    initializeState(directory);
    const legacy = format === 'legacy inline';
    const row = {
      id: 'owner',
      projectId: 'project',
      title: 'Owner',
      lineage: { parentThreadId: null },
      status: 'completed',
      latestRunId: legacy ? 'old-run' : 'new-run',
      activeRunId: null,
      blockedOnThreadWait: false,
      pendingBackgroundTasks: [],
      pullRequests: [],
    };
    const thread = {
      ...row,
      branch: null,
      worktreePath: null,
      modelSelection: { instanceId: 'codex', model: 'gpt-6.1-sol' },
    };
    const oldRun = { id: 'old-run', ordinal: 1, status: 'completed' };
    const oldItem = {
      id: 'saved-item',
      threadId: 'owner',
      runId: 'old-run',
      type: 'command_execution',
      ordinal: 0,
      status: 'completed',
      text: 'Retained command',
    };
    const newItem = {
      ...oldItem,
      id: 'fresh-item',
      runId: row.latestRunId,
      ordinal: 1,
      text: 'New command',
    };
    const emptyProjection = {
      thread,
      attempts: [],
      runtimeRequests: [],
      providerThreads: [],
      messages: [],
    };
    const positions: (number | undefined)[] = [];
    let sendThread: ((values: unknown[]) => void) | undefined;
    const host = await websocketProtocol((raw, send) => {
      const request = z
        .object({
          _tag: z.string(),
          id: z.string().optional(),
          tag: z.string().optional(),
          payload: z.object({ afterSequence: z.number().optional() }).optional(),
        })
        .parse(raw);
      if (request._tag !== 'Request') return;
      const reply = (values: unknown[]) => send({ _tag: 'Chunk', requestId: request.id, values });
      if (request.tag === 'orchestration.getArchivedShellSnapshot') {
        send({
          _tag: 'Exit',
          requestId: request.id,
          exit: { _tag: 'Success', value: { snapshotSequence: 11, threads: [] } },
        });
      } else if (request.tag === 'orchestration.subscribeShell') {
        reply([
          {
            kind: 'snapshot',
            snapshot: { snapshotSequence: 11, threads: [row], archivedThreads: [], projects: [] },
          },
          { kind: 'synchronized' },
        ]);
      } else if (request.tag === 'orchestration.subscribeThread') {
        positions.push(request.payload?.afterSequence);
        sendThread = reply;
      } else throw new Error('Unexpected observation request');
    });
    const store = sqliteObservationCheckpoints(directory);
    const key = `t3:${host.origin}:thread:owner`;
    let observer: Awaited<ReturnType<typeof t3Observations>> | undefined;
    try {
      const checkpoint = legacy
        ? { value: JSON.stringify({ ...emptyProjection, runs: [oldRun], turnItems: [oldItem] }) }
        : {
            value: JSON.stringify({ format: 'projection-1', thread, count: 2 }),
            entities: [
              { id: '["runs","old-run"]', value: JSON.stringify(oldRun) },
              { id: '["unknownCollection","extra"]', value: '{"id":"extra"}' },
            ],
          };
      expect(await Effect.runPromise(store.publish(key, 0, { sequence: 10, ...checkpoint }))).toBe(
        true
      );
      const current = await t3Observations({
        origin: host.origin,
        checkpoints: store,
        credential: async () => ({
          token: 'controlled-observer',
          expiresAt: Date.now() + 86400000,
        }),
        report: () => undefined,
        run: Effect.runPromise,
      });
      observer = current;
      current.retain('owner');
      await vi.waitFor(() => expect(sendThread).toBeTypeOf('function'));
      expect(positions).toEqual([legacy ? 10 : undefined]);
      if (legacy) {
        expect(current.activity('owner').items).toMatchObject([
          { itemId: 'saved-item', text: 'Retained command' },
        ]);
        sendThread?.([
          {
            kind: 'event',
            sequence: 11,
            event: { type: 'turn-item.updated', threadId: 'owner', payload: newItem },
          },
          { kind: 'synchronized' },
        ]);
        await vi.waitFor(() =>
          expect(current.activity('owner').items).toMatchObject([
            { itemId: 'saved-item', text: 'Retained command' },
            { itemId: 'fresh-item', text: 'New command' },
          ])
        );
      } else {
        expect(() => current.activity('owner')).toThrow(ObservationUnknown);
        expect(current.inactive('owner', 'new-run')).toBe('busy');
        sendThread?.([
          {
            kind: 'snapshot',
            snapshotSequence: 11,
            projection: {
              ...emptyProjection,
              runs: [{ id: 'new-run', ordinal: 2, status: 'completed' }],
              turnItems: [newItem],
            },
          },
          { kind: 'synchronized' },
        ]);
        await vi.waitFor(() =>
          expect(current.activity('owner')).toMatchObject({
            recentRuns: [{ runId: 'new-run' }],
            items: [{ itemId: 'fresh-item', text: 'New command' }],
          })
        );
      }
      const stored = await Effect.runPromise(store.read(key));
      expect(stored).toMatchObject({ revision: 2, sequence: 11 });
      if (!legacy)
        expect(stored?.entities?.map(({ id }) => id)).toEqual([
          '["runs","new-run"]',
          '["turnItems","fresh-item"]',
        ]);
    } finally {
      await observer?.close();
      await host.close();
      await rm(directory, { recursive: true, force: true });
    }
  }
);
