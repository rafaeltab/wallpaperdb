import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { Effect } from 'effect';
import { z } from 'zod';
import { t3Execution, t3Observations } from '../src/index.js';
import {
  controlledObservationCheckpoints,
  drivenAdapterIntegrationTests,
  websocketProtocol,
} from '@wallpaperdb/factory-test-fixtures';

it(
  'preserves busy archived descendants discovered while shell metadata awaits family recovery',
  drivenAdapterIntegrationTests,
  async () => {
    const directory = await mkdtemp(join(tmpdir(), 'factory-archive-concurrency-'));

    const row = (id: string, status = 'completed') => ({
      id,
      projectId: 'project',
      title: id,
      lineage: { parentThreadId: id === 'child' ? 'owner' : null },
      archivedAt: id === 'child' ? '2026-11-01T00:00:00Z' : null,
      status,
      latestRunId: 'run',
      activeRunId: status === 'running' ? 'run' : null,
      blockedOnThreadWait: false,
      pendingBackgroundTasks: [],
      pullRequests: [],
    });
    let shellUpdate: ((values: unknown[]) => void) | undefined;
    let archiveReply: (() => void) | undefined;
    let familyReply: (() => void) | undefined;
    let childUpdate: ((values: unknown[]) => void) | undefined;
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
      const result = (value: unknown) =>
        send({ _tag: 'Exit', requestId: request.id, exit: { _tag: 'Success', value } });
      if (request.tag === 'orchestration.subscribeShell') {
        shellUpdate = reply;
        reply([
          {
            kind: 'snapshot',
            snapshot: { snapshotSequence: 10, threads: [row('owner')], archivedThreads: [] },
          },
          { kind: 'synchronized' },
        ]);
      } else if (request.tag === 'orchestration.getArchivedShellSnapshot') {
        archiveReply = () => result({ snapshotSequence: 30, threads: [row('child', 'running')] });
      } else if (request.tag === 'orchestration.getThreadFamily') {
        familyReply = () => result({ snapshotSequence: 21, threads: [] });
      } else if (request.tag === 'orchestration.subscribeThread') {
        const id = request.payload?.threadId;
        if (!id) throw new Error('Missing managed thread');
        if (id === 'child') childUpdate = reply;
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
              runs: [{ id: 'run', ordinal: 1, status: id === 'child' ? 'running' : 'completed' }],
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
    const checkpoints = controlledObservationCheckpoints();
    const observer = await t3Observations({
      origin: host.origin,
      checkpoints,
      credential: async () => ({ token: 'controlled-observer', expiresAt: Date.now() + 86400000 }),
      report: () => undefined,
      run: Effect.runPromise,
    });
    try {
      observer.retainJob(819, 'archive-job', 'owner');
      await vi.waitFor(() => {
        expect(shellUpdate).toBeDefined();
        expect(archiveReply).toBeDefined();
        expect(observer.list('project')).toContainEqual({ threadId: 'owner', title: 'owner' });
      });
      shellUpdate?.([
        {
          kind: 'thread.updated',
          sequence: 20,
          thread: { ...row('owner'), title: 'updated owner' },
        },
        { kind: 'thread.removed', sequence: 21, threadId: 'removed' },
      ]);
      await vi.waitFor(() => expect(familyReply).toBeDefined());
      archiveReply?.();
      await vi.waitFor(async () =>
        expect(
          (await Effect.runPromise(checkpoints.read(`t3:${host.origin}:archive`)))?.sequence
        ).toBe(30)
      );
      familyReply?.();
      await vi.waitFor(() => {
        expect(observer.inventoryReady()).toBe(true);
        expect(observer.list('project')).toContainEqual({
          threadId: 'owner',
          title: 'updated owner',
        });
      });
      expect(observer.inactive('owner', 'run')).toBe('busy');
      const execution = t3Execution({
        readMainTip: () => Promise.reject(new Error('Unexpected read of main')),
        binary: 'unused',
        project: directory,
        projectId: 'project',
        observations: observer,
      });
      if (!execution.isIdle) throw new Error('Missing receipt-independent inactivity observation');
      expect(await Effect.runPromise(execution.isIdle('owner', 'run'))).toBe(false);
      expect(observer.list('project')).toContainEqual({ threadId: 'child', title: 'child' });
      expect(observer.retireIssue(819)).toBe(false);
      await vi.waitFor(() => expect(childUpdate).toBeDefined());
      childUpdate?.([
        {
          kind: 'event',
          sequence: 40,
          event: {
            threadId: 'child',
            type: 'run.updated',
            payload: { id: 'run', ordinal: 1, status: 'completed' },
          },
        },
      ]);
      shellUpdate?.([{ kind: 'thread.updated', sequence: 40, thread: row('child') }]);
      await vi.waitFor(() => expect(observer.inactive('owner', 'run')).toBe('idle'));
      expect(await Effect.runPromise(execution.isIdle('owner', 'run'))).toBe(true);
      expect(observer.retireIssue(819)).toBe(true);
    } finally {
      await observer.close();
      await host.close();
      await rm(directory, { recursive: true, force: true });
    }
  }
);

it(
  'subscribes to all descendants of a retained root absent from inventory',
  drivenAdapterIntegrationTests,
  async () => {
    const row = (id: string, parentThreadId: string) => ({
      id,
      title: id,
      projectId: 'project',
      lineage: { parentThreadId },
      status: 'idle',
      latestRunId: null,
      activeRunId: null,
      blockedOnThreadWait: false,
      pendingBackgroundTasks: [],
      pullRequests: [],
    });
    const requested = new Set<string>();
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
      if (request.tag === 'orchestration.subscribeShell') {
        send({
          _tag: 'Chunk',
          requestId: request.id,
          values: [
            {
              kind: 'snapshot',
              snapshot: {
                snapshotSequence: 10,
                projects: [],
                threads: [
                  row('early-grandchild', 'child'),
                  row('child', 'root'),
                  row('late-grandchild', 'child'),
                  row('sibling', 'root'),
                ],
                archivedThreads: [],
              },
            },
            { kind: 'synchronized' },
          ],
        });
      } else if (request.tag === 'orchestration.getArchivedShellSnapshot') {
        send({
          _tag: 'Exit',
          requestId: request.id,
          exit: { _tag: 'Success', value: { snapshotSequence: 10, threads: [] } },
        });
      } else if (request.tag === 'orchestration.subscribeThread') {
        const id = request.payload?.threadId;
        if (!id) throw new Error('Missing retained lineage subscription');
        requested.add(id);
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
      observer.retain('root');
      await vi.waitFor(
        () =>
          expect([...requested].sort()).toEqual([
            'child',
            'early-grandchild',
            'late-grandchild',
            'root',
            'sibling',
          ]),
        { timeout: 3500 }
      );
    } finally {
      await observer.close();
      await host.close();
    }
  }
);

it(
  'bootstraps archived descendants and discovers descendants created below a finished parent',
  drivenAdapterIntegrationTests,
  async () => {
    const requested = new Set<string>();
    let metadataUpdate!: (value: unknown) => void;
    const row = (id: string, parentThreadId: string | null, archivedAt: string | null = null) => ({
      id,
      projectId: 'project',
      title: id,
      lineage: { parentThreadId },
      archivedAt,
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
          payload: z.object({ threadId: z.string().optional() }).optional(),
        })
        .parse(raw);
      if (request._tag !== 'Request') return;
      const reply = (values: unknown[]) => send({ _tag: 'Chunk', requestId: request.id, values });
      if (request.tag === 'orchestration.subscribeShell') {
        metadataUpdate = (value) => reply([value]);
        reply([
          {
            kind: 'snapshot',
            snapshot: {
              snapshotSequence: 10,
              projects: [],
              threads: [row('owner', null)],
              archivedThreads: [],
            },
          },
          { kind: 'synchronized' },
        ]);
      } else if (request.tag === 'orchestration.getArchivedShellSnapshot') {
        send({
          _tag: 'Exit',
          requestId: request.id,
          exit: {
            _tag: 'Success',
            value: {
              snapshotSequence: 10,
              projects: [],
              threads: [row('archived-child', 'owner', '2026-11-01T00:00:00Z')],
            },
          },
        });
      } else if (request.tag === 'orchestration.getThreadFamily') {
        expect(request.payload?.threadId).toBe('new-grandchild');
        send({
          _tag: 'Exit',
          requestId: request.id,
          exit: {
            _tag: 'Success',
            value: {
              snapshotSequence: 15,
              threads: [
                row('archived-child', 'owner', '2026-11-01T00:00:00Z'),
                row('new-grandchild', 'archived-child', '2026-11-01T00:00:00Z'),
              ],
            },
          },
        });
      } else {
        const id = request.payload?.threadId;
        if (!id) throw new Error('Missing managed thread');
        requested.add(id);
        reply([
          {
            kind: 'snapshot',
            snapshotSequence: 10,
            projection: {
              thread: {
                ...row(id, null),
                modelSelection: { instanceId: 'codex', model: 'gpt-6.1-sol' },
                branch: 'factory/owner',
                worktreePath: '/managed/worktree',
              },
              runs: [{ id: 'run', ordinal: 1, status: 'completed' }],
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
      expect(observer.retainJob(819, 'existing-job', 'owner')).toBe(true);
      expect(observer.retireIssue(819)).toBe(false);
      await vi.waitFor(() => expect([...requested].sort()).toEqual(['archived-child', 'owner']));
      metadataUpdate({
        kind: 'thread.removed',
        sequence: 15,
        threadId: 'new-grandchild',
      });
      await vi.waitFor(() =>
        expect([...requested].sort()).toEqual(['archived-child', 'new-grandchild', 'owner'])
      );
      await vi.waitFor(() => expect(observer.inactive('owner', 'run')).toBe('idle'));
      expect(observer.retireIssue(819)).toBe(true);
      await vi.waitFor(() => expect(host.connections()).toBe(1));
      expect(observer.retainJob(819, 'existing-job', 'owner')).toBe(false);
      expect(observer.inactive('owner', 'run')).toBe('busy');
    } finally {
      await observer.close();
      await host.close();
    }
  }
);

it.each([
  {
    title: 'Usage limit reached',
    watching: true,
    expected: { kind: 'provider-limited', resetAt: 1796698800000, waiting: true },
    retires: false,
  },
  {
    title: 'Usage limit reached',
    watching: false,
    expected: { kind: 'provider-limited', resetAt: 1796698800000 },
    retires: true,
  },
  { title: 'Provider unavailable', watching: true, expected: 'waiting', retires: false },
])(
  'reports a descendant failed with $title (owner watching: $watching)',
  drivenAdapterIntegrationTests,
  async ({ title, watching, expected, retires }) => {
    const row = (id: string) => ({
      id,
      projectId: 'project',
      title: id,
      lineage: { parentThreadId: id === 'child' ? 'owner' : null },
      status: id === 'child' ? 'failed' : 'completed',
      latestRunId: 'run',
      activeRunId: null,
      blockedOnThreadWait: false,
      pendingBackgroundTasks: [],
      pullRequests: id === 'owner' && watching ? [{ watching: true }] : [],
    });
    const item = (id: string, type: string, itemTitle: string, ordinal: number) => ({
      id,
      threadId: 'child',
      runId: 'run',
      type,
      ordinal,
      status: type === 'error' ? 'failed' : 'completed',
      title: itemTitle,
    });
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
                modelSelection: { instanceId: 'claudeAgent', model: 'claude-opus-5-5' },
                branch: null,
                worktreePath: null,
              },
              runs: [{ id: 'run', ordinal: 1, status: id === 'child' ? 'failed' : 'completed' }],
              attempts: [],
              runtimeRequests: [],
              providerThreads: [],
              messages: [],
              turnItems:
                id === 'child'
                  ? [
                      item(
                        'turn-item:provider:claudeAgent:native-item:usage-limit%3Aturn%3Afive_hour%3A1796698800',
                        'system_notice',
                        'Claude usage limit reached.',
                        1
                      ),
                      item('turn-item:terminal-failure', 'error', title, 2),
                    ]
                  : [],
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
      observer.retainJob(1044, 'limited-job', 'owner');
      await vi.waitFor(() => expect(observer.inactive('owner', 'run')).toEqual(expected));
      expect(observer.retireIssue(1044)).toBe(retires);
    } finally {
      await observer.close();
      await host.close();
    }
  }
);
