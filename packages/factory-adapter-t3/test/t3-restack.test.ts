import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Effect } from 'effect';
import { expect, it } from 'vitest';
import { drivenAdapterIntegrationTests } from '@wallpaperdb/factory-test-fixtures/tags';
import { t3RebaseResolver, t3Restacker } from '../src/index.js';
import { setupRestackFixture } from './fixtures/restack.js';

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
