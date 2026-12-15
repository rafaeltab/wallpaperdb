import { execFileSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Effect } from 'effect';
import { expect, it } from 'vitest';
import { initializeState, publisher, readRecord } from '@wallpaperdb/factory-platform';
import { drivenAdapterIntegrationTests } from '@wallpaperdb/factory-test-fixtures/tags';
import {
  fileMcpAuthorization,
  ObservationUnknown,
  t3Execution,
  t3RebaseResolver,
  t3Restacker,
  type T3Observations,
} from '../src/index.js';

interface FakeT3State {
  threads: {
    threadId: string;
    projectId: string;
    title: string;
    branch: string;
    worktreePath: string;
    providerInstanceId: string;
    model: string;
    status: string;
    pendingRequestCount: number;
    latestRunId: string;
    runs: { id: string; ordinal: number; status: string }[];
    messages: { role: string; runId?: string; text: string }[];
    pendingQuestion?: { id: string; text: string; startedAt: string };
    busyChild?: boolean;
  }[];
  sent: { threadId: string; message: string }[];
}

async function setupRestackFixture() {
  const directory = await mkdtemp(join(tmpdir(), 'factory-t3-restack-'));
  initializeState(directory);
  const project = join(directory, 'project');
  const worktree = join(directory, 'worktree');
  await mkdir(project, { recursive: true });
  await mkdir(worktree, { recursive: true });

  const git = (cwd: string, args: string[]) =>
    execFileSync('git', args, {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();

  git(project, ['init', '--initial-branch=main']);
  git(project, ['config', 'user.name', 'Test']);
  git(project, ['config', 'user.email', 'test@example.invalid']);
  await writeFile(join(project, 'base.txt'), 'base');
  git(project, ['add', '.']);
  git(project, ['commit', '-m', 'base']);
  const boundary = git(project, ['rev-parse', 'HEAD']);

  git(project, ['switch', '-c', 'topic']);
  await writeFile(join(project, 'topic.txt'), 'topic');
  git(project, ['add', '.']);
  git(project, ['commit', '-m', 'topic']);
  const oldHead = git(project, ['rev-parse', 'HEAD']);

  git(project, ['switch', 'main']);
  await writeFile(join(project, 'onto.txt'), 'onto');
  git(project, ['add', '.']);
  git(project, ['commit', '-m', 'onto']);
  const onto = git(project, ['rev-parse', 'HEAD']);

  await rm(worktree, { recursive: true, force: true });
  git(project, ['worktree', 'add', '-B', 'feat/700', worktree, onto]);

  const stateFile = join(directory, 't3-state.json');
  const saveState = (state: FakeT3State) => writeFile(stateFile, JSON.stringify(state, null, 2));
  const loadState = async (): Promise<FakeT3State> => JSON.parse(await readFile(stateFile, 'utf8'));
  await saveState({ threads: [], sent: [] });

  await writeFile(join(directory, 'auth'), 'Bearer controlled', { mode: 0o600 });
  const binary = join(directory, 't3');
  await writeFile(
    binary,
    `#!/usr/bin/env node
const fs = require('node:fs');
const stateFile = ${JSON.stringify(stateFile)};
const worktree = ${JSON.stringify(worktree)};
const state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
const args = process.argv.slice(2);
if (args[0] === 'thread' && args[1] === 'list') {
  console.log(JSON.stringify(state.threads.map((t) => ({ threadId: t.threadId, title: t.title, status: t.status }))));
  process.exit(0);
}
if (args[0] === 'thread' && args[1] === 'show') {
  const thread = state.threads.find((t) => t.threadId === args[2]);
  if (!thread) process.exit(1);
  console.log(JSON.stringify({
    thread: {
      threadId: thread.threadId,
      projectId: thread.projectId,
      title: thread.title,
      branch: thread.branch,
      worktreePath: thread.worktreePath,
      providerInstanceId: thread.providerInstanceId,
      model: thread.model,
      status: thread.status,
      pendingRequestCount: thread.pendingRequestCount,
      latestRunId: thread.latestRunId,
    },
    messages: thread.messages,
  }));
  process.exit(0);
}
if (args[0] === 'thread' && args[1] === 'start') {
  const flag = (name) => {
    const index = args.indexOf(name);
    return index >= 0 ? args[index + 1] : undefined;
  };
  const threadId = 'restack-thread-' + (state.threads.length + 1);
  state.threads.push({
    threadId,
    projectId: args[2],
    title: flag('--title'),
    branch: flag('--branch'),
    worktreePath: worktree,
    providerInstanceId: flag('--provider') || 'codex',
    model: flag('--model') || 'gpt-6.1-sol',
    status: 'running',
    pendingRequestCount: 0,
    latestRunId: 'run-1',
    runs: [{ id: 'run-1', ordinal: 1, status: 'running' }],
    messages: [{ role: 'user', text: args[3] }],
  });
  fs.writeFileSync(stateFile, JSON.stringify(state, null, 2));
  console.log(JSON.stringify({ threadId }));
  process.exit(0);
}
if (args[0] === 'thread' && args[1] === 'send') {
  const thread = state.threads.find((t) => t.threadId === args[2]);
  state.sent.push({ threadId: args[2], message: args[3] });
  if (thread) {
    thread.status = 'running';
    thread.messages.push({ role: 'user', text: args[3] });
  }
  fs.writeFileSync(stateFile, JSON.stringify(state, null, 2));
  console.log(JSON.stringify({ ok: true }));
  process.exit(0);
}
if (args[0] === 'acp-mcp-call') {
  const tool = args[1];
  const input = JSON.parse(args[2]);
  if (tool === 't3_runtime_settings_read') {
    console.log(JSON.stringify({ structuredContent: { runtimeMode: 'full-access', providers: [] } }));
    process.exit(0);
  }
  if (tool === 't3_thread_create') {
    const threadId = 'restack-thread-' + (state.threads.length + 1);
    state.threads.push({
      threadId,
      projectId: input.projectId,
      title: input.title,
      branch: input.branch,
      worktreePath: worktree,
      providerInstanceId: 'codex',
      model: 'gpt-6.1-sol',
      status: 'running',
      pendingRequestCount: 0,
      latestRunId: 'run-1',
      runs: [{ id: 'run-1', ordinal: 1, status: 'running' }],
      messages: [{ role: 'user', text: input.message }],
    });
    fs.writeFileSync(stateFile, JSON.stringify(state, null, 2));
    console.log(JSON.stringify({ structuredContent: { threadId } }));
    process.exit(0);
  }
  if (tool === 't3_thread_read') {
    const thread = state.threads.find((t) => t.threadId === input.threadId);
    if (!thread) process.exit(1);
    const items = thread.pendingQuestion
      ? [{
          itemId: thread.pendingQuestion.id,
          runId: thread.latestRunId,
          type: 'user_input_request',
          status: 'waiting',
          text: thread.pendingQuestion.text,
          sourceThreadId: thread.threadId,
          visibility: 'local',
          position: 0,
          updatedAt: thread.pendingQuestion.startedAt,
        }]
      : [];
    console.log(JSON.stringify({
      structuredContent: {
        thread: {
          threadId: thread.threadId,
          status: thread.status,
          latestRunId: thread.latestRunId,
          pendingRequestCount: thread.pendingRequestCount,
          blockedOnThreadWait: false,
          pendingBackgroundTasks: [],
          activeRunId: thread.status === 'running' ? thread.latestRunId : null,
          pullRequests: [],
        },
        recentRuns: thread.runs.map((r) => ({
          runId: r.id,
          ordinal: r.ordinal,
          status: r.status,
          startedAt: '2026-12-09T00:00:00.000Z',
        })),
        items,
        hasMore: false,
        nextPosition: null,
      },
    }));
    process.exit(0);
  }
  if (tool === 't3_thread_list') {
    console.log(JSON.stringify({
      structuredContent: {
        threads: state.threads.map((t) => ({ threadId: t.threadId, parentThreadId: null, title: t.title, status: t.status })),
        nextCursor: null,
      },
    }));
    process.exit(0);
  }
}
process.exit(2);
`
  );
  await chmod(binary, 0o700);

  const initWorktreeOn = async (branch: string, from: string) => {
    git(worktree, ['checkout', '-B', branch, from]);
    git(worktree, ['config', 'user.name', 'Test']);
    git(worktree, ['config', 'user.email', 'test@example.invalid']);
    await writeFile(join(worktree, 'replayed.txt'), 'resolved');
    git(worktree, ['add', '.']);
    git(worktree, ['commit', '-m', 'replayed topic']);
    return git(worktree, ['rev-parse', 'HEAD']);
  };

  const openJournal = (name: string) => {
    const dir = join(directory, name);
    return {
      read: (record: string) => readRecord(dir, record),
      write: publisher(dir),
    };
  };

  return {
    directory,
    project,
    worktree,
    binary,
    boundary,
    oldHead,
    onto,
    git,
    saveState,
    loadState,
    initWorktreeOn,
    openJournal,
    mcp: {
      mcpEndpoint: 'http://127.0.0.1:1/mcp',
      mcpAuthorization: fileMcpAuthorization(join(directory, 'auth')),
    },
    cleanup: async () => {
      await rm(directory, { recursive: true, force: true });
    },
  };
}

function stateReceipt(
  jobId: string,
  pr: number,
  onto: string,
  head: string,
  reviewed?: string,
  classification?: 'SIMPLE' | 'COMPLEX'
) {
  const payload = JSON.stringify({
    version: 1,
    kind: 'state',
    jobId,
    implemented: String(pr),
    base: onto,
    checked: head,
    ...(reviewed ? { reviewed } : {}),
    checks: { format: true, lint: true, tests: true, crap: true, coverage: true },
  });
  return classification ? `<RESTACK>${classification}</RESTACK>\n${payload}` : payload;
}

function createRestackObservations(
  worktree: string,
  opId: string,
  branch: string,
  state: { status: string; pending: number }
): T3Observations {
  return {
    inventoryReady: () => true,
    retain: () => undefined,
    retainIdentity: () => undefined,
    releaseIdentity: () => undefined,
    retainJob: () => undefined,
    list: () => [
      { threadId: 'obs-restack', title: `Factory restack ${opId}`, status: state.status },
    ],
    show: () => ({
      thread: {
        threadId: 'obs-restack',
        projectId: 'project-id',
        title: `Factory restack ${opId}`,
        branch,
        worktreePath: worktree,
        providerInstanceId: 'codex',
        model: 'gpt-6.1-sol',
        status: state.status,
        pendingRequestCount: state.pending,
        latestRunId: 'run-obs',
        latestRunOrdinal: 1,
      },
      messages: [],
    }),
    inactive: () => 'idle' as const,
    activity: () => ({
      thread: {
        threadId: 'obs-restack',
        status: state.status,
        latestRunId: 'run-obs',
        pendingRequestCount: state.pending,
        blockedOnThreadWait: false,
        pendingBackgroundTasks: [],
        activeRunId: null,
        pullRequests: [],
      },
      recentRuns: [
        {
          runId: 'run-obs',
          ordinal: 1,
          status: state.status,
          startedAt: '2026-12-09T00:00:00.000Z',
        },
      ],
      items: state.pending
        ? [
            {
              itemId: 'q-obs',
              runId: 'run-obs',
              type: 'user_input_request',
              status: 'waiting',
              text: 'Observed pending question?',
              sourceThreadId: 'obs-restack',
              visibility: 'local',
              position: 0,
              updatedAt: '2026-12-09T00:00:00.000Z',
            },
          ]
        : [],
      hasMore: false,
      nextPosition: null,
    }),
    close: async () => undefined,
  } as unknown as T3Observations;
}

it(
  'resolves SIMPLE and COMPLEX managed conflicts and completes independent review via t3RebaseResolver',
  drivenAdapterIntegrationTests,
  async () => {
    const f = await setupRestackFixture();
    try {
      const resolver = t3RebaseResolver({
        binary: f.binary,
        project: f.project,
        projectId: 'project-id',
        directory: join(f.directory, 'conflicts'),
        ...f.mcp,
      });
      const request = {
        id: 'rebase-104',
        pr: 104,
        comparison: {
          expectedHead: f.oldHead,
          boundary: f.boundary,
          onto: f.onto,
          branch: 'feat/104',
          previousTarget: 'main',
          target: 'main',
          checks: [],
        },
      };

      expect(await Effect.runPromise(resolver.resolve(request))).toEqual({ kind: 'pending' });
      const state = await f.loadState();
      expect(state.threads).toHaveLength(1);
      const thread = state.threads[0];
      const resolvedHead = await f.initWorktreeOn(thread.branch, f.onto);
      const key = thread.branch.replace('factory-restack/', '');

      thread.status = 'completed';
      thread.runs = [{ id: 'run-1', ordinal: 1, status: 'completed' }];
      thread.messages.push({
        role: 'assistant',
        runId: 'run-1',
        text: stateReceipt(key, 104, f.onto, resolvedHead, undefined, 'COMPLEX'),
      });
      await f.saveState(state);

      expect(await Effect.runPromise(resolver.resolve(request))).toEqual({
        kind: 'resolved',
        head: resolvedHead,
        classification: 'complex',
      });

      expect(await Effect.runPromise(resolver.review(request, resolvedHead))).toEqual({
        kind: 'pending',
      });
      const afterReviewSend = await f.loadState();
      expect(afterReviewSend.sent).toHaveLength(1);

      await writeFile(join(f.worktree, 'review-fix.txt'), 'reviewed');
      f.git(f.worktree, ['add', '.']);
      f.git(f.worktree, ['commit', '-m', 'review fix']);
      const reviewedHead = f.git(f.worktree, ['rev-parse', 'HEAD']);
      const reviewThread = afterReviewSend.threads[0];
      reviewThread.status = 'completed';
      reviewThread.latestRunId = 'run-2';
      reviewThread.runs.push({ id: 'run-2', ordinal: 2, status: 'completed' });
      reviewThread.messages.push({
        role: 'assistant',
        runId: 'run-2',
        text: stateReceipt(key, 104, f.onto, reviewedHead, reviewedHead),
      });
      await f.saveState(afterReviewSend);

      expect(await Effect.runPromise(resolver.review(request, resolvedHead))).toEqual({
        kind: 'reviewed',
        head: reviewedHead,
      });
    } finally {
      await f.cleanup();
    }
  }
);

it(
  'parks t3Restacker in awaiting-answer while the recovery thread has a pending question',
  drivenAdapterIntegrationTests,
  async () => {
    const f = await setupRestackFixture();
    try {
      const operation = {
        mode: 'managed-conflict' as const,
        id: 'op-question',
        number: 205,
        pr: 'https://github.com/rafaeltab/wallpaperdb/pull/205',
        oldHead: f.oldHead,
        parent: f.boundary,
        onto: f.onto,
        context: 'preserve tests',
      };
      const restacker = t3Restacker(
        { binary: f.binary, project: f.project, projectId: 'project-id', ...f.mcp },
        operation,
        f.openJournal('question-journal')
      );

      const launched = await Effect.runPromise(restacker.resolve());
      expect(launched.bindingAvailable).toBe(false);
      const state = await f.loadState();
      const thread = state.threads[0];
      await f.initWorktreeOn(thread.branch, f.onto);

      thread.pendingRequestCount = 1;
      thread.pendingQuestion = {
        id: 'req-1',
        text: 'Should we preserve the legacy flag?',
        startedAt: '2026-12-09T00:00:00.000Z',
      };
      await f.saveState(state);

      expect(await Effect.runPromise(restacker.resolve())).toMatchObject({
        phase: 'awaiting-answer',
        active: false,
        question: 'Should we preserve the legacy flag?',
      });
    } finally {
      await f.cleanup();
    }
  }
);

it(
  'reconciles malformed and legacy recovery responses without charging migration against ordinary budget until exhaustion',
  drivenAdapterIntegrationTests,
  async () => {
    const f = await setupRestackFixture();
    try {
      const operation = {
        mode: 'managed-conflict' as const,
        id: 'op-reconcile',
        number: 205,
        pr: 'https://github.com/rafaeltab/wallpaperdb/pull/205',
        oldHead: f.oldHead,
        parent: f.boundary,
        onto: f.onto,
        context: 'preserve tests',
      };
      const restacker = t3Restacker(
        {
          binary: f.binary,
          project: f.project,
          projectId: 'project-id',
          reconciliationLimit: 2,
          ...f.mcp,
        },
        operation,
        f.openJournal('reconcile-journal')
      );

      await Effect.runPromise(restacker.resolve());
      const state = await f.loadState();
      const thread = state.threads[0];
      await f.initWorktreeOn(thread.branch, f.onto);

      thread.status = 'completed';
      thread.runs = [{ id: 'run-1', ordinal: 1, status: 'completed' }];
      thread.messages.push({ role: 'assistant', runId: 'run-1', text: '{"operation": "broken' });
      await f.saveState(state);
      expect((await Effect.runPromise(restacker.resolve())).commit).toBeUndefined();
      const afterFirst = await f.loadState();
      expect(afterFirst.sent).toHaveLength(1);

      const t2 = afterFirst.threads[0];
      t2.status = 'completed';
      t2.latestRunId = 'run-2';
      t2.runs.push({ id: 'run-2', ordinal: 2, status: 'completed' });
      t2.messages.push({
        role: 'assistant',
        runId: 'run-2',
        text: JSON.stringify({ operation: operation.id, outcome: 'SIMPLE' }),
      });
      await f.saveState(afterFirst);
      expect((await Effect.runPromise(restacker.resolve())).commit).toBeUndefined();
      const afterMigration = await f.loadState();
      expect(afterMigration.sent).toHaveLength(2);

      const t3 = afterMigration.threads[0];
      t3.status = 'completed';
      t3.latestRunId = 'run-3';
      t3.runs.push({ id: 'run-3', ordinal: 3, status: 'completed' });
      t3.messages.push({ role: 'assistant', runId: 'run-3', text: 'Still no receipt' });
      await f.saveState(afterMigration);
      await Effect.runPromise(restacker.resolve());

      const afterThird = await f.loadState();
      const t4 = afterThird.threads[0];
      t4.status = 'completed';
      t4.latestRunId = 'run-4';
      t4.runs.push({ id: 'run-4', ordinal: 4, status: 'completed' });
      t4.messages.push({ role: 'assistant', runId: 'run-4', text: 'Exhausted' });
      await f.saveState(afterThird);
      expect(await Effect.runPromise(restacker.resolve())).toMatchObject({
        phase: 'manual-recovery',
        active: false,
      });
    } finally {
      await f.cleanup();
    }
  }
);

it(
  'enters manual-recovery when the resolution head drifts after acceptance',
  drivenAdapterIntegrationTests,
  async () => {
    const f = await setupRestackFixture();
    try {
      const operation = {
        mode: 'managed-conflict' as const,
        id: 'op-drift',
        number: 205,
        pr: 'https://github.com/rafaeltab/wallpaperdb/pull/205',
        oldHead: f.oldHead,
        parent: f.boundary,
        onto: f.onto,
        context: 'preserve tests',
      };
      const restacker = t3Restacker(
        { binary: f.binary, project: f.project, projectId: 'project-id', ...f.mcp },
        operation,
        f.openJournal('drift-journal')
      );

      await Effect.runPromise(restacker.resolve());
      const state = await f.loadState();
      const thread = state.threads[0];
      const head1 = await f.initWorktreeOn(thread.branch, f.onto);
      thread.status = 'completed';
      thread.runs = [{ id: 'run-1', ordinal: 1, status: 'completed' }];
      thread.messages.push({
        role: 'assistant',
        runId: 'run-1',
        text: stateReceipt(operation.id, 205, f.onto, head1, undefined, 'SIMPLE'),
      });
      await f.saveState(state);
      expect(await Effect.runPromise(restacker.resolve())).toMatchObject({
        commit: head1,
        classification: 'SIMPLE',
      });

      await writeFile(join(f.worktree, 'extra.txt'), 'drift');
      f.git(f.worktree, ['add', '.']);
      f.git(f.worktree, ['commit', '-m', 'drift']);
      const head2 = f.git(f.worktree, ['rev-parse', 'HEAD']);
      thread.messages.push({
        role: 'assistant',
        runId: 'run-1',
        text: stateReceipt(operation.id, 205, f.onto, head2, undefined, 'SIMPLE'),
      });
      await f.saveState(state);

      expect(await Effect.runPromise(restacker.resolve())).toMatchObject({
        phase: 'manual-recovery',
        progress: 'Resolution head changed before publication',
      });
    } finally {
      await f.cleanup();
    }
  }
);

it(
  'persists cancellation and rejects review when the restack thread is cancelled',
  drivenAdapterIntegrationTests,
  async () => {
    const f = await setupRestackFixture();
    try {
      const operation = {
        mode: 'managed-conflict' as const,
        id: 'op-cancel',
        number: 205,
        pr: 'https://github.com/rafaeltab/wallpaperdb/pull/205',
        oldHead: f.oldHead,
        parent: f.boundary,
        onto: f.onto,
        context: '',
      };
      const restacker = t3Restacker(
        { binary: f.binary, project: f.project, projectId: 'project-id', ...f.mcp },
        operation,
        f.openJournal('cancel-journal')
      );

      await Effect.runPromise(restacker.resolve());
      const state = await f.loadState();
      const thread = state.threads[0];
      const head = await f.initWorktreeOn(thread.branch, f.onto);
      thread.status = 'cancelled';
      await f.saveState(state);

      expect(await Effect.runPromise(restacker.resolve())).toMatchObject({
        phase: 'manual-recovery',
        active: false,
      });
      expect(await Effect.runPromise(restacker.review(head))).toBe(false);
    } finally {
      await f.cleanup();
    }
  }
);

it(
  'enters manual-recovery when the persisted worker owner mismatches the live thread',
  drivenAdapterIntegrationTests,
  async () => {
    const f = await setupRestackFixture();
    try {
      const operation = {
        mode: 'managed-conflict' as const,
        id: 'op-owner',
        number: 205,
        pr: 'https://github.com/rafaeltab/wallpaperdb/pull/205',
        oldHead: f.oldHead,
        parent: f.boundary,
        onto: f.onto,
        context: '',
      };
      const branch = `factory-restack/${operation.id}`;
      await f.initWorktreeOn(branch, f.onto);
      await f.saveState({
        threads: [
          {
            threadId: 'live-owner',
            projectId: 'project-id',
            title: `Factory restack ${operation.id}`,
            branch,
            worktreePath: f.worktree,
            providerInstanceId: 'codex',
            model: 'gpt-6.1-sol',
            status: 'completed',
            pendingRequestCount: 0,
            latestRunId: 'run-1',
            runs: [{ id: 'run-1', ordinal: 1, status: 'completed' }],
            messages: [],
          },
        ],
        sent: [],
      });
      const ownerJournal = f.openJournal('owner-journal');
      await ownerJournal.write('worker.json', { threadId: 'different-owner' });
      await ownerJournal.write('launch.json', operation);

      const ownerRestacker = t3Restacker(
        { binary: f.binary, project: f.project, projectId: 'project-id', ...f.mcp },
        operation,
        ownerJournal
      );
      expect(await Effect.runPromise(ownerRestacker.resolve())).toMatchObject({
        phase: 'manual-recovery',
        active: false,
        threadId: 'different-owner',
      });
    } finally {
      await f.cleanup();
    }
  }
);

it(
  'uses T3Observations in t3Execution and reports ambiguous while thread details are unknown',
  drivenAdapterIntegrationTests,
  async () => {
    const f = await setupRestackFixture();
    try {
      let showThrowsUnknown = true;
      const observations = {
        inventoryReady: () => true,
        retain: () => undefined,
        retainIdentity: () => undefined,
        releaseIdentity: () => undefined,
        retainJob: () => undefined,
        list: () => [
          { threadId: 'obs-1', title: 'Factory #700 [factory:job-700]', status: 'running' },
        ],
        show: () => {
          if (showThrowsUnknown) throw new ObservationUnknown('not yet cached');
          return {
            thread: {
              threadId: 'obs-1',
              projectId: 'project-id',
              title: 'Factory #700 [factory:job-700]',
              branch: 'feat/700',
              worktreePath: f.worktree,
              providerInstanceId: 'codex',
              model: 'gpt-6.1-sol',
              status: 'running',
              pendingRequestCount: 0,
              latestRunId: 'run-1',
            },
            messages: [],
          };
        },
        inactive: () => 'busy' as const,
        activity: () => ({ items: [] }),
        close: async () => undefined,
      } as unknown as T3Observations;

      const exec = t3Execution({
        readMainTip: () => Promise.reject(new Error('Unexpected read of main')),
        binary: f.binary,
        project: f.project,
        projectId: 'project-id',
        observations,
        ...f.mcp,
      });
      const intent = {
        id: 'job-700',
        issue: 700,
        issueUrl: 'https://github.com/rafaeltab/wallpaperdb/issues/700',
        base: f.onto,
        context: '',
        branch: 'feat/700',
        createdAt: 1,
        expectedStage: 'implementation' as const,
      };
      expect(await Effect.runPromise(exec.observe(intent))).toEqual({ kind: 'ambiguous' });

      showThrowsUnknown = false;
      expect(await Effect.runPromise(exec.observe(intent))).toMatchObject({
        kind: 'unverified',
        threadId: 'obs-1',
        status: 'running',
      });
    } finally {
      await f.cleanup();
    }
  }
);

it(
  'reads pending questions through T3Observations and rejects branches that do not contain onto',
  drivenAdapterIntegrationTests,
  async () => {
    const f = await setupRestackFixture();
    try {
      const obsOp = {
        mode: 'managed-conflict' as const,
        id: 'op-observed',
        number: 700,
        pr: 'https://github.com/rafaeltab/wallpaperdb/pull/700',
        oldHead: f.oldHead,
        parent: f.boundary,
        onto: f.onto,
        context: '',
      };
      const obsBranch = `factory-restack/${obsOp.id}`;
      f.git(f.worktree, ['checkout', '-B', obsBranch, f.oldHead]);
      const obsJournal = f.openJournal('obs-restack-journal');
      await obsJournal.write('launch.json', obsOp);

      const obsState = { status: 'completed', pending: 1 };
      const obsRestacker = t3Restacker(
        {
          binary: f.binary,
          project: f.project,
          projectId: 'project-id',
          observations: createRestackObservations(f.worktree, obsOp.id, obsBranch, obsState),
        },
        obsOp,
        obsJournal
      );

      expect(await Effect.runPromise(obsRestacker.resolve())).toMatchObject({
        phase: 'awaiting-answer',
        question: 'Observed pending question?',
      });

      obsState.pending = 0;
      const nonOnto = await Effect.runPromise(obsRestacker.resolve());
      expect(nonOnto.commit).toBeUndefined();
    } finally {
      await f.cleanup();
    }
  }
);

it(
  'treats plain detached HEAD as unavailable and recognizes an active rebase-merge head-name as a managed replay',
  drivenAdapterIntegrationTests,
  async () => {
    const f = await setupRestackFixture();
    try {
      const obsOp = {
        mode: 'managed-conflict' as const,
        id: 'op-replay-detached',
        number: 700,
        pr: 'https://github.com/rafaeltab/wallpaperdb/pull/700',
        oldHead: f.oldHead,
        parent: f.boundary,
        onto: f.onto,
        context: '',
      };
      const obsBranch = `factory-restack/${obsOp.id}`;
      f.git(f.worktree, ['checkout', '-B', obsBranch, f.oldHead]);
      f.git(f.worktree, ['checkout', '--detach', f.oldHead]);
      const obsJournal = f.openJournal('detached-journal');
      await obsJournal.write('launch.json', obsOp);

      const obsState = { status: 'completed', pending: 0 };
      const obsRestacker = t3Restacker(
        {
          binary: f.binary,
          project: f.project,
          projectId: 'project-id',
          observations: createRestackObservations(f.worktree, obsOp.id, obsBranch, obsState),
        },
        obsOp,
        obsJournal
      );

      expect(await Effect.runPromise(obsRestacker.resolve())).toMatchObject({
        bindingAvailable: false,
      });

      const gitDir = f.git(f.worktree, ['rev-parse', '--absolute-git-dir']);
      await mkdir(join(gitDir, 'rebase-merge'), { recursive: true });
      await writeFile(join(gitDir, 'rebase-merge', 'head-name'), `refs/heads/${obsBranch}\n`);
      obsState.status = 'running';

      expect(await Effect.runPromise(obsRestacker.resolve())).toMatchObject({
        phase: 'resolving',
        bindingAvailable: true,
        threadId: 'obs-restack',
      });
    } finally {
      await f.cleanup();
    }
  }
);
