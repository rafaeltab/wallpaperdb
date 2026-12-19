import { expect, it, vi } from 'vitest';
import { Effect } from 'effect';
import { z } from 'zod';
import { t3Observations, ObservationUnknown } from '../src/index.js';
import type { ObservationCheckpointUpdate } from '@wallpaperdb/factory-capabilities/observe';
import {
  controlledObservationCheckpoints,
  drivenAdapterIntegrationTests,
  websocketProtocol,
} from '@wallpaperdb/factory-test-fixtures';

it.each(['owner', 'child'])(
  'keeps inactivity unverified when %s watcher metadata is omitted',
  drivenAdapterIntegrationTests,
  async (missing) => {
    const row = (id: string, enriched = true) => ({
      id,
      projectId: 'project',
      title: id,
      lineage: { parentThreadId: id === 'child' ? 'owner' : null },
      status: 'completed',
      latestRunId: 'run',
      activeRunId: null,
      blockedOnThreadWait: false,
      pendingBackgroundTasks: [],
      ...(enriched ? { pullRequests: [] } : {}),
    });
    let update: ((value: unknown) => void) | undefined;
    const host = await websocketProtocol((raw, send) => {
      const request = z
        .object({
          _tag: z.string(),
          id: z.string().optional(),
          tag: z.string().optional(),
          payload: z.object({ threadId: z.string().optional() }).optional(),
        })
        .parse(raw);
      if (request._tag !== 'Request') return;
      const reply = (values: unknown[]) => send({ _tag: 'Chunk', requestId: request.id, values });
      if (request.tag === 'orchestration.subscribeShell') {
        update = (value) => reply([value]);
        reply([
          {
            kind: 'snapshot',
            snapshot: {
              snapshotSequence: 10,
              threads: [row('owner'), row('child')],
              archivedThreads: [],
              projects: [],
            },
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
        const id = request.payload?.threadId;
        if (!id) throw new Error('Missing managed thread');
        reply([
          {
            kind: 'snapshot',
            snapshotSequence: 10,
            projection: {
              thread: {
                ...row(id),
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
    const observer = await t3Observations({
      origin: host.origin,
      checkpoints: controlledObservationCheckpoints(),
      credential: async () => ({ token: 'controlled-observer', expiresAt: Date.now() + 86400000 }),
      report: () => undefined,
      run: Effect.runPromise,
    });
    try {
      observer.retainJob(819, 'watcher-job', 'owner');
      await vi.waitFor(() => expect(observer.inactive('owner', 'run')).toBe('idle'));
      if (!update) throw new Error('Missing shell stream');
      update({ kind: 'thread.updated', sequence: 15, thread: row(missing, false) });
      await vi.waitFor(() => expect(observer.inactive('owner', 'run')).toBe('busy'));
      expect(observer.retireIssue(819)).toBe(false);
      update({
        kind: 'thread.updated',
        sequence: 20,
        thread: { ...row(missing), pullRequests: [{ watching: true }] },
      });
      await vi.waitFor(() => expect(observer.inactive('owner', 'run')).toBe('waiting'));
      expect(observer.retireIssue(819)).toBe(false);
      update({ kind: 'thread.updated', sequence: 25, thread: row(missing) });
      await vi.waitFor(() => expect(observer.inactive('owner', 'run')).toBe('idle'));
      expect(observer.retireIssue(819)).toBe(true);
    } finally {
      await observer.close();
      await host.close();
    }
  }
);

it(
  'observes only managed lineage, replaces historical activity by identity and retains facts across disconnect and restart',
  drivenAdapterIntegrationTests,
  async () => {
    const requested: string[] = [];
    const ownerCursors: (number | undefined)[] = [];
    let update!: (value: unknown) => void;
    let inventoryUpdate!: (value: unknown) => void;
    const thread = (id: string, parentThreadId: string | null) => ({
      id,
      projectId: 'project',
      title: id,
      lineage: { parentThreadId },
      status: 'completed',
      latestRunId: 'run',
      activeRunId: null,
      blockedOnThreadWait: false,
      pendingBackgroundTasks: [],
      pullRequests: [],
    });
    const host = await websocketProtocol((raw, send) => {
      const request = z
        .object({
          _tag: z.string(),
          id: z.string().optional(),
          tag: z.string().optional(),
          payload: z
            .object({ threadId: z.string().optional(), afterSequence: z.number().optional() })
            .optional(),
        })
        .parse(raw);
      if (request._tag !== 'Request') return;
      if (request.tag === 'orchestration.subscribeShell') {
        inventoryUpdate = (value) =>
          send({ _tag: 'Chunk', requestId: request.id, values: [value] });
        send({
          _tag: 'Chunk',
          requestId: request.id,
          values: [
            {
              kind: 'snapshot',
              snapshot: {
                snapshotSequence: 10,
                threads: [
                  thread('owner', null),
                  thread('child', 'owner'),
                  thread('unrelated', null),
                ],
                archivedThreads: [],
                projects: [],
              },
            },
            { kind: 'synchronized' },
          ],
        });
      } else if (request.tag === 'orchestration.getArchivedShellSnapshot') {
        send({
          _tag: 'Exit',
          requestId: request.id,
          exit: { _tag: 'Success', value: { snapshotSequence: 10, threads: [], projects: [] } },
        });
      } else {
        const id = request.payload?.threadId;
        if (!id) throw new Error('Missing thread');
        requested.push(id);
        if (id === 'owner') {
          ownerCursors.push(request.payload?.afterSequence);
          update = (value) => send({ _tag: 'Chunk', requestId: request.id, values: [value] });
          if (request.payload?.afterSequence !== undefined) return;
        }
        send({
          _tag: 'Chunk',
          requestId: request.id,
          values: [
            {
              kind: 'snapshot',
              snapshotSequence: 10,
              projection: {
                thread: {
                  ...thread(id, null),
                  modelSelection: { instanceId: 'codex', model: 'gpt-6.1-sol' },
                  branch: 'factory/owner',
                  worktreePath: '/managed/worktree',
                },
                runs: [{ id: 'run', ordinal: 1, status: 'completed' }],
                attempts: [],
                runtimeRequests: [],
                providerThreads: [],
                messages: [],
                turnItems:
                  id === 'owner'
                    ? [
                        {
                          id: 'historical',
                          threadId: id,
                          runId: 'run',
                          nodeId: null,
                          type: 'command_execution',
                          ordinal: 0,
                          status: 'pending',
                          updatedAt: '2026-11-20T12:00:00.000Z',
                        },
                      ]
                    : [],
                visibleTurnItems: [],
              },
            },
            { kind: 'synchronized' },
          ],
        });
      }
    });
    const publications: {
      stream: string;
      revision: number;
      update: ObservationCheckpointUpdate;
    }[] = [];
    let rejectOwnerUpdate = true;
    const backing = new Map();
    const checkpoints = controlledObservationCheckpoints(backing);
    const observer = await t3Observations({
      origin: host.origin,
      checkpoints: {
        read: checkpoints.read,
        publish: (stream, revision, update) => {
          publications.push({ stream, revision, update });
          if (rejectOwnerUpdate && stream.endsWith('thread:owner') && update.sequence === 15) {
            rejectOwnerUpdate = false;
            return Effect.succeed(false);
          }
          return checkpoints.publish(stream, revision, update);
        },
      },
      credential: async () => ({ token: 'controlled-observer', expiresAt: Date.now() + 86400000 }),
      report: () => undefined,
      run: Effect.runPromise,
    });
    try {
      observer.retain('owner');
      await vi.waitFor(() => expect([...requested].sort()).toEqual(['child', 'owner']));
      await vi.waitFor(() =>
        expect(observer.activity('owner').items).toMatchObject([
          { itemId: 'historical', status: 'pending', updatedAt: '2026-11-20T12:00:00.000Z' },
        ])
      );
      expect(observer.inactive('owner', 'run')).toBe('busy');
      const completed = {
        kind: 'event',
        sequence: 15,
        event: {
          type: 'turn-item.updated',
          threadId: 'owner',
          payload: {
            id: 'historical',
            threadId: 'owner',
            runId: 'run',
            nodeId: null,
            type: 'command_execution',
            ordinal: 0,
            status: 'completed',
          },
        },
      };
      update(completed);
      await vi.waitFor(() => expect(ownerCursors).toEqual([undefined, 10]), { timeout: 5000 });
      expect(observer.activity('owner').items).toMatchObject([{ status: 'pending' }]);
      update(completed);
      await vi.waitFor(() =>
        expect(observer.activity('owner').items).toMatchObject([
          { itemId: 'historical', status: 'completed' },
        ])
      );
      expect(observer.inactive('owner', 'run')).toBe('busy');
      const attempts = publications.filter(
        (entry) => entry.stream.endsWith('thread:owner') && entry.update.sequence === 15
      );
      expect(attempts.map(({ revision }) => revision)).toEqual([1, 1]);
      expect(attempts[1].update.entities).toHaveLength(1);
      inventoryUpdate({ kind: 'thread.updated', sequence: 15, thread: thread('owner', null) });
      update({ kind: 'synchronized' });
      await vi.waitFor(() => expect(observer.inactive('owner', 'run')).toBe('idle'));
      expect(observer.activity('owner').items).toHaveLength(1);
      inventoryUpdate({
        kind: 'thread.updated',
        sequence: 20,
        thread: {
          ...thread('owner', null),
          latestRunId: 'resumed',
          activeRunId: 'resumed',
          status: 'running',
        },
      });
      await vi.waitFor(() => expect(() => observer.show('owner', 1)).toThrow(ObservationUnknown));
      inventoryUpdate({
        kind: 'snapshot',
        snapshot: { snapshotSequence: 25, threads: [], archivedThreads: [], projects: [] },
      });
      await vi.waitFor(() => expect(observer.list('project')).toEqual([]));
      expect(observer.inactive('owner', 'run')).toBe('busy');
      await host.close();
      await vi.waitFor(() => expect(observer.inactive('owner', 'run')).toBe('busy'));
      expect(observer.activity('owner').items).toMatchObject([
        { itemId: 'historical', status: 'completed' },
      ]);
      await observer.close();
      const reopened = await t3Observations({
        origin: host.origin,
        checkpoints: controlledObservationCheckpoints(backing),
        credential: async () => ({
          token: 'controlled-observer',
          expiresAt: Date.now() + 86400000,
        }),
        report: () => undefined,
        run: Effect.runPromise,
      });
      try {
        reopened.retain('owner');
        await vi.waitFor(() =>
          expect(reopened.activity('owner').items).toMatchObject([
            { itemId: 'historical', status: 'completed' },
          ])
        );
        expect(reopened.inactive('owner', 'run')).toBe('busy');
      } finally {
        await reopened.close();
      }
    } finally {
      await observer.close();
      await host.close();
    }
  }
);

it(
  'projects user and assistant messages in show and emits minimal entity checkpoint deltas on shell updates',
  drivenAdapterIntegrationTests,
  async () => {
    const threadRow = (id: string, title = id) => ({
      id,
      projectId: 'project',
      title,
      lineage: { parentThreadId: null },
      status: 'completed',
      latestRunId: 'run-1',
      activeRunId: null,
      blockedOnThreadWait: false,
      pendingBackgroundTasks: [],
      pullRequests: [],
    });
    let pushShell: ((values: unknown[]) => void) | undefined;
    let pushThread: ((values: unknown[]) => void) | undefined;
    const host = await websocketProtocol((raw, send) => {
      const request = z
        .object({
          _tag: z.string(),
          id: z.string().optional(),
          tag: z.string().optional(),
          payload: z.object({ threadId: z.string().optional() }).optional(),
        })
        .parse(raw);
      if (request._tag !== 'Request') return;
      const reply = (values: unknown[]) => send({ _tag: 'Chunk', requestId: request.id, values });
      if (request.tag === 'orchestration.subscribeShell') {
        pushShell = reply;
        reply([
          {
            kind: 'snapshot',
            snapshot: {
              snapshotSequence: 10,
              threads: [threadRow('owner'), threadRow('sibling')],
              archivedThreads: [],
            },
          },
          { kind: 'synchronized' },
        ]);
      } else if (request.tag === 'orchestration.getArchivedShellSnapshot') {
        send({
          _tag: 'Exit',
          requestId: request.id,
          exit: { _tag: 'Success', value: { snapshotSequence: 10, threads: [] } },
        });
      } else if (request.tag === 'orchestration.subscribeThread') {
        pushThread = reply;
        reply([
          {
            kind: 'snapshot',
            snapshotSequence: 10,
            projection: {
              thread: {
                ...threadRow('owner'),
                modelSelection: { instanceId: 'codex', model: 'gpt-6.1-sol' },
                branch: null,
                worktreePath: null,
              },
              runs: [{ id: 'run-1', ordinal: 1, status: 'completed' }],
              attempts: [],
              runtimeRequests: [],
              providerThreads: [],
              messages: [],
              turnItems: [
                {
                  id: 'm1',
                  threadId: 'owner',
                  runId: 'run-1',
                  type: 'user_message',
                  ordinal: 1,
                  status: 'completed',
                  text: 'start task',
                },
                {
                  id: 'm2',
                  threadId: 'owner',
                  runId: null,
                  type: 'assistant_message',
                  ordinal: 2,
                  status: 'completed',
                  text: 'done task',
                },
              ],
            },
          },
          { kind: 'synchronized' },
        ]);
      }
    });
    const checkpoints = controlledObservationCheckpoints();
    let threadStream: string | undefined;
    const trackedCheckpoints = {
      read: checkpoints.read,
      publish: (
        stream: string,
        revision: number,
        update: Parameters<typeof checkpoints.publish>[2]
      ) => {
        if (stream.endsWith(':thread:owner')) threadStream = stream;
        return checkpoints.publish(stream, revision, update);
      },
    };
    const observer = await t3Observations({
      origin: host.origin,
      checkpoints: trackedCheckpoints,
      credential: async () => ({ token: 'controlled-observer', expiresAt: Date.now() + 86400000 }),
      report: () => undefined,
      run: Effect.runPromise,
    });
    try {
      observer.retain('owner');
      await vi.waitFor(() =>
        expect(observer.show('owner', 10).messages).toEqual([
          { role: 'user', runId: 'run-1', text: 'start task' },
          { role: 'assistant', text: 'done task' },
        ])
      );
      pushShell?.([
        {
          kind: 'thread.updated',
          sequence: 11,
          thread: threadRow('sibling', 'Updated sibling'),
        },
      ]);
      await vi.waitFor(() =>
        expect(observer.list('project')).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ threadId: 'sibling', title: 'Updated sibling' }),
          ])
        )
      );
      pushThread?.([
        {
          kind: 'snapshot',
          snapshotSequence: 12,
          projection: {
            thread: {
              ...threadRow('owner'),
              modelSelection: { instanceId: 'codex', model: 'gpt-6.1-sol' },
              branch: null,
              worktreePath: null,
            },
            runs: [{ id: 'run-1', ordinal: 1, status: 'completed' }],
            attempts: [],
            runtimeRequests: [],
            providerThreads: [],
            messages: [],
            turnItems: [
              {
                id: 'm1',
                threadId: 'owner',
                runId: 'run-1',
                type: 'user_message',
                ordinal: 1,
                status: 'completed',
                text: 'start task',
              },
            ],
          },
        },
      ]);
      await vi.waitFor(() =>
        expect(observer.show('owner', 10).messages).toEqual([
          { role: 'user', runId: 'run-1', text: 'start task' },
        ])
      );
      await vi.waitFor(async () => {
        expect(threadStream).toBeDefined();
        const saved = await Effect.runPromise(checkpoints.read(threadStream ?? ''));
        expect(saved?.sequence).toBe(12);
        expect(saved?.entities?.map((entry) => entry.id)).not.toContain('["turnItems","m2"]');
      });
    } finally {
      await observer.close();
      await host.close();
    }
  }
);
