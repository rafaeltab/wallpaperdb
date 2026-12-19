import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Effect } from 'effect';
import { expect, it } from 'vitest';
import { drivenAdapterIntegrationTests } from '@wallpaperdb/factory-test-fixtures/tags';
import { ObservationUnknown, t3Execution, t3Restacker, type T3Observations } from '../src/index.js';
import { setupRestackFixture } from './fixtures/restack.js';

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
