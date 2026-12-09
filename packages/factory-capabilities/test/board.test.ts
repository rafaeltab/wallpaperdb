import { Effect, Layer } from 'effect';
import { expect, it } from 'vitest';
import {
  type BoardCommand,
  BoardCommands,
  type BoardPlan,
  type BoardRecord,
  BoardStore,
  type CommandRecord,
  makeBoard,
  ReconciliationReset,
  ReconciliationResetLive,
} from '../src/capabilities/board/index.js';
import { type Status, Time, Unavailable } from '../src/capabilities/job/index.js';
import { Observations, type ScheduleSnapshot } from '../src/capabilities/observe/index.js';
import {
  AttemptStore,
  IPlanner,
  type PlanningAttempt,
  Scheduler,
} from '../src/capabilities/plan/index.js';
import {
  issueObservation,
  parkedSnapshot,
  pullObservation,
  stoppedImplementationSnapshot,
} from './fixtures/v2.js';
import { capabilityTests } from './helpers/tags.js';

const base = 'a'.repeat(40);
const head = 'b'.repeat(40);
const nextHead = 'c'.repeat(40);

function controlledBoardStore(initial?: {
  record?: BoardRecord;
  commands?: CommandRecord[];
  planBases?: Record<string, NonNullable<CommandRecord['basis']>>;
}) {
  let saved: BoardRecord | undefined = initial?.record;
  const commands = new Map<string, CommandRecord>(
    (initial?.commands ?? []).map((record) => [record.request.commandId, record])
  );
  const planBases = new Map<string, NonNullable<CommandRecord['basis']>>(
    Object.entries(initial?.planBases ?? {})
  );
  let failAcceptOnce = false;
  let failClaimOnce = false;
  let rejectSaveOnce = false;

  const store: BoardStore = {
    read: () => Effect.sync(() => saved),
    save: (record, expectedCursor) =>
      Effect.sync(() => {
        if (rejectSaveOnce) {
          rejectSaveOnce = false;
          return false;
        }
        if ((saved?.snapshot.cursor ?? null) !== expectedCursor) return false;
        saved = record;
        return true;
      }),
    command: (id) => Effect.sync(() => commands.get(id)),
    accept: (record) =>
      Effect.gen(function* () {
        if (failAcceptOnce) {
          failAcceptOnce = false;
          commands.set(record.request.commandId, record);
          return yield* Effect.fail(new Unavailable({ operation: 'accept', cause: 'uncertain' }));
        }
        if (commands.has(record.request.commandId)) return false;
        commands.set(record.request.commandId, record);
        const result = record.receipt.result;
        if (record.basis && result && 'planId' in result) {
          planBases.set(result.planId, record.basis);
        }
        return true;
      }),
    claim: (record) =>
      Effect.gen(function* () {
        if (failClaimOnce) {
          failClaimOnce = false;
          commands.set(record.request.commandId, record);
          return yield* Effect.fail(new Unavailable({ operation: 'claim', cause: 'uncertain' }));
        }
        const existing = commands.get(record.request.commandId);
        if (existing?.receipt.state !== 'accepted') return false;
        commands.set(record.request.commandId, record);
        return true;
      }),
    finish: (record) =>
      Effect.sync(() => {
        commands.set(record.request.commandId, record);
        const result = record.receipt.result;
        if (record.basis && result && 'planId' in result) {
          planBases.set(result.planId, record.basis);
        }
      }),
    interruptPending: (reasons, at) =>
      Effect.sync(() => {
        for (const [id, record] of commands.entries()) {
          if (record.receipt.state === 'accepted') {
            commands.set(id, {
              ...record,
              receipt: {
                ...record.receipt,
                state: 'rejected',
                completedAt: at,
                reasons: [reasons.unstarted],
              },
            });
          } else if (record.receipt.state === 'running') {
            commands.set(id, {
              ...record,
              receipt: {
                ...record.receipt,
                state: 'uncertain',
                completedAt: at,
                reasons: [reasons.started],
              },
            });
          }
        }
      }),
    planBasis: (id) => Effect.sync(() => planBases.get(id)),
  };

  return {
    store,
    commands,
    failNextAccept() {
      failAcceptOnce = true;
    },
    failNextClaim() {
      failClaimOnce = true;
    },
    rejectNextSave() {
      rejectSaveOnce = true;
    },
  };
}

function baseSnapshot(overrides: Partial<ScheduleSnapshot> = {}): ScheduleSnapshot {
  return {
    state: { revision: 0, paused: false, concurrency: 2, allowance: 4, admissions: [] },
    jobs: [],
    localWork: [],
    observations: { state: 'initial', stale: false },
    ...overrides,
  };
}

async function createBoard(options: {
  scopeId?: string;
  epoch?: string;
  initial?: ScheduleSnapshot;
  initialPlan?: BoardPlan;
  now?: () => number;
  store?: BoardStore;
  execute?: BoardCommands['execute'];
  attempts?: AttemptStore;
  planner?: IPlanner;
}) {
  const store = options.store ?? controlledBoardStore().store;
  const commands: BoardCommands = {
    execute:
      options.execute ??
      (() =>
        Effect.succeed({
          state: 'succeeded' as const,
          result: null,
          reasons: [],
        })),
  };
  const effect = makeBoard({
    scopeId: options.scopeId ?? 'board-test',
    epoch: options.epoch ?? 'epoch-1',
    initial: options.initial ?? baseSnapshot(),
    initialPlan: options.initialPlan,
  }).pipe(
    Effect.provideService(BoardStore, store),
    Effect.provideService(BoardCommands, commands),
    Effect.provideService(Time, { now: () => Effect.succeed(options.now?.() ?? 10_000) })
  );
  const withAttempts = options.attempts
    ? effect.pipe(Effect.provideService(AttemptStore, options.attempts))
    : effect;
  return Effect.runPromise(
    options.planner
      ? withAttempts.pipe(Effect.provideService(IPlanner, options.planner))
      : withAttempts
  );
}

it(
  'projects rich issues, pull requests, stacks, reviews, CI checks, repairs, threads, coverage, search, and deltas',
  capabilityTests,
  async () => {
    let clock = 20_000;
    const assignee = {
      id: 'U1',
      login: 'rafaeltab',
      name: 'Rafael',
      avatarUrl: 'https://example.invalid/avatar.png',
      url: 'https://github.com/rafaeltab',
    };
    const reviewer = {
      id: 'U2',
      login: 'reviewer',
      name: 'Reviewer',
      avatarUrl: null,
      url: 'https://github.com/reviewer',
    };
    const issue1 = issueObservation(1, {
      title: 'Parent Epic',
      projectStatus: 'In Progress',
      assignees: ['rafaeltab'],
      assigneeDetails: [assignee],
      pullRequests: [101],
    });
    const issue2 = issueObservation(2, {
      title: 'Child Feature',
      parents: [1],
      blockers: [1],
      nativeParent: 1,
      nativeBlockers: [1],
      projectStatus: 'Planned',
      pullRequests: [102],
      evaluation: {
        allowed: false,
        blockersReady: false,
        verifiedAt: 19_000,
        reason: 'Blocked by #1',
        prerequisites: [
          {
            issue: 1,
            pr: 101,
            commit: head,
            parent: base,
            prBase: 'main',
            basis: 'verified-unmerged',
          },
        ],
      },
    });
    const issue3 = issueObservation(3, {
      title: 'Ready Standalone',
      projectStatus: 'Planned',
      evaluation: {
        allowed: true,
        blockersReady: true,
        verifiedAt: 19_000,
        prerequisites: [],
      },
    });
    const issue4 = issueObservation(4, {
      title: 'Unobserved Rich Metadata',
      candidate: false,
      assigneeDetails: undefined,
      labelDetails: undefined,
      projectDetails: undefined,
      projectStatus: 'Backlog',
    });

    const pr101 = pullObservation(101, {
      head,
      headBranch: 'feat/1',
      base,
      baseBranch: 'main',
      linkedIssues: [1],
      review: 'APPROVED',
      ci: 'SUCCESS',
      mergeability: 'MERGEABLE',
      checkRuns: [
        {
          id: 'cr-1',
          name: 'build',
          state: 'passed',
          requirement: 'required',
          url: 'https://ci/1',
          head,
          startedAt: '2026-01-01T00:00:00Z',
          completedAt: '2026-01-01T00:01:00Z',
        },
        {
          id: 'cr-2',
          name: 'e2e',
          state: 'passed',
          requirement: 'required',
          url: 'https://ci/2',
          head,
          startedAt: '2026-01-01T00:00:00Z',
          completedAt: '2026-01-01T00:02:00Z',
        },
      ],
      reviewersComplete: true,
      reviewers: [{ user: reviewer, state: 'approved', submittedAt: '2026-01-01T00:00:00Z', head }],
    });
    const pr102 = pullObservation(102, {
      head: nextHead,
      headBranch: 'feat/2',
      base: head,
      baseBranch: 'feat/1',
      linkedIssues: [2],
      review: 'CHANGES_REQUESTED',
      ci: 'FAILURE',
      mergeability: 'CONFLICTING',
      checkRuns: [
        {
          id: 'cr-3',
          name: 'unit',
          state: 'failed',
          requirement: 'required',
          url: 'https://ci/3',
          head: nextHead,
          startedAt: '2026-01-01T00:00:00Z',
          completedAt: '2026-01-01T00:01:00Z',
        },
        {
          id: 'cr-4',
          name: 'lint',
          state: 'running',
          requirement: 'required',
          url: null,
          head: nextHead,
          startedAt: '2026-01-01T00:00:00Z',
          completedAt: null,
        },
        {
          id: 'cr-5',
          name: 'optional',
          state: 'skipped',
          requirement: 'optional',
          url: null,
          head: nextHead,
          startedAt: null,
          completedAt: null,
        },
      ],
      reviewersComplete: true,
      reviewers: [
        {
          user: reviewer,
          state: 'changes-requested',
          submittedAt: '2026-01-01T00:01:00Z',
          head: nextHead,
        },
      ],
    });

    const runningJob: Extract<Status, { kind: 'job' }> = {
      kind: 'job',
      controlRevision: 1,
      stageIndex: 1,
      elapsedMs: 5000,
      intent: {
        id: 'job-1',
        issue: 1,
        issueUrl: issue1.url,
        issueTitle: issue1.title,
        base,
        prBase: 'main',
        context: 'Implement parent',
        branch: 'feat/1',
        createdAt: 15_000,
        expectedStage: 'implementation',
        execution: {
          provider: 'codex',
          model: 'gpt-5',
          effort: 'high',
          mode: 'standard',
          permissionLevel: 'full-access',
        },
      },
      publication: { pr: 101, url: pr101.url, commit: head },
      execution: {
        kind: 'found',
        threadId: 'thread-1',
        status: 'running',
        run: { id: 'run-2', ordinal: 2 },
        worktree: '/tmp/wt-1',
        branch: 'feat/1',
        model: 'gpt-5',
        backgroundTasks: 1,
      },
      delivery: {
        stage: 'ci',
        commit: head,
        ready: false,
        landed: false,
        active: true,
        activity: 'waiting-for-ci',
        progress: 'Waiting for CI',
        deadline: 50_000,
        pr: {
          kind: 'found',
          number: 101,
          url: pr101.url,
          commit: head,
          base: 'main',
          ready: false,
          landed: false,
          mergeability: 'clean',
          ci: { failed: false, progress: '1/2 checks passed' },
        },
      },
    };

    const retryableJob: Extract<Status, { kind: 'job' }> = {
      kind: 'job',
      controlRevision: 2,
      stageIndex: 0,
      elapsedMs: 3000,
      intent: {
        id: 'job-2',
        issue: 2,
        issueUrl: issue2.url,
        issueTitle: issue2.title,
        base: head,
        prBase: 'feat/1',
        context: 'Implement child',
        branch: 'feat/2',
        createdAt: 16_000,
        expectedStage: 'implementation',
      },
      execution: {
        kind: 'found',
        threadId: 'thread-2',
        status: 'failed',
        run: { id: 'run-fail', ordinal: 1 },
        worktree: '/tmp/wt-2',
        branch: 'feat/2',
        model: 'gpt-5',
      },
      retry: {
        index: 0,
        attempt: 1,
        runId: 'run-fail',
        threadId: 'thread-2',
        revision: 2,
        base: head,
      },
      delivery: {
        stage: 'babysitting',
        commit: nextHead,
        ready: false,
        landed: false,
        active: false,
        ciRepair: true,
        activity: 'continuation-pending',
        progress: 'Worker failed during CI repair',
        pr: {
          kind: 'found',
          number: 102,
          url: pr102.url,
          commit: nextHead,
          base: 'feat/1',
          ready: false,
          landed: false,
          mergeability: 'conflicting',
          ci: { failed: true, failingNames: ['unit'], progress: 'unit failed' },
        },
      },
    };

    const initial = baseSnapshot({
      state: {
        revision: 3,
        controlsRevision: 3,
        paused: false,
        concurrency: 2,
        allowance: 4,
        ignoredCiChecks: ['codecov/patch'],
        admissions: [
          { issue: 1, base, context: 'Implement parent' },
          { issue: 2, base: head, prBase: 'feat/1', context: 'Implement child' },
        ],
        actions: [
          {
            state: 'running',
            repairSlot: true,
            failingChecks: ['unit'],
            action: {
              id: `repair:102:${nextHead}:1`,
              kind: 'ci-repair',
              reason: 'Fix unit failure',
              dependsOn: ['impl-2'],
              pr: 102,
              head: nextHead,
            },
          },
          {
            state: 'running',
            conflictSlot: true,
            action: {
              id: 'rebase-102',
              kind: 'rebase',
              reason: 'Rebase #102 onto #101',
              dependsOn: [],
              topic: { kind: 'pr', pr: 102, head: nextHead },
              destination: { kind: 'pr', pr: 101, head },
            },
            progress: {
              phase: 'conflicted',
              id: 'conflict-1',
              comparison: {
                branch: 'feat/2',
                previousTarget: 'main',
                target: 'feat/1',
                expectedHead: nextHead,
                boundary: base,
                onto: head,
                checks: [],
              },
            },
          },
        ],
      },
      jobs: [runningJob, retryableJob],
      localWork: [
        {
          intent: runningJob.intent,
          control: { revision: 1, cancelled: false, claimed: [0, 1] },
        },
        {
          intent: retryableJob.intent,
          control: { revision: 2, cancelled: false, claimed: [0] },
        },
      ],
      threads: {
        state: 'current',
        stale: false,
        observedAt: 19_500,
        browserOrigin: 'http://127.0.0.1:3773',
        facts: {
          environmentId: 'env-1',
          projectId: 'proj-1',
          threads: [
            {
              threadId: 'thread-1',
              title: 'Issue #1',
              createdAt: '2026-01-01T00:00:00Z',
              updatedAt: '2026-01-01T00:02:00Z',
              status: 'running',
              branch: 'feat/1',
              worktree: '/tmp/wt-1',
              associationState: 'evidenced',
              associations: [{ issue: 1, evidence: 'factory-binding', observedAt: 19_000 }],
              pullRequests: [{ repository: 'rafaeltab/wallpaperdb', number: 101, url: pr101.url }],
            },
          ],
        },
      },
      permissions: {
        automationBlocked: false,
        checks: [
          { permission: 'project-read', state: 'granted' },
          { permission: 'issues-read', state: 'granted' },
          { permission: 'pull-requests-read', state: 'granted' },
        ],
      },
      observations: {
        state: 'current',
        stale: false,
        observedAt: 19_000,
        startedAt: 19_800,
        refreshActive: true,
        facts: {
          verifiedPrBases: [{ base: 101, tip: 102 }],
          defaultBranch: { name: 'main', tip: base },
          issues: [issue1, issue2, issue3, issue4],
          pullRequests: [pr101, pr102],
        },
      },
    });

    const board = await createBoard({ initial, now: () => clock });
    const snapshot = board.snapshot();
    expect(snapshot.meta.coverage.state).toBe('partial');
    expect(Object.keys(snapshot.entities.items).length).toBeGreaterThanOrEqual(3);
    expect(Object.keys(snapshot.entities.stacks).length).toBeGreaterThanOrEqual(1);
    expect(snapshot.entities.users['user:U1']).toBeDefined();
    expect(snapshot.entities.pullRequests['pr:rafaeltab/wallpaperdb/101']).toBeDefined();
    expect(snapshot.entities.pullRequests['pr:rafaeltab/wallpaperdb/102']).toBeDefined();

    // Details & search (valid query, pagination, invalid token).
    const firstItemId = Object.keys(
      snapshot.entities.items
    )[0] as keyof typeof snapshot.entities.items;
    const detail = board.details(firstItemId);
    expect(detail?.itemId).toBe(firstItemId);
    expect(board.details('item:missing')).toBeUndefined();

    const searchAll = board.search('', 2, undefined);
    expect('_tag' in searchAll).toBe(false);
    if (!('_tag' in searchAll)) {
      expect(searchAll.hits.length).toBe(2);
      expect(searchAll.nextPageToken).not.toBeNull();
      const page2 = board.search('', 2, searchAll.nextPageToken ?? undefined);
      expect('_tag' in page2).toBe(false);
    }
    const searchTitle = board.search('Child', 10, undefined);
    expect('_tag' in searchTitle).toBe(false);
    if (!('_tag' in searchTitle)) {
      expect(searchTitle.hits.some((hit) => hit.issue.number === 2)).toBe(true);
    }
    const searchNumber = board.search('#3', 10, undefined);
    expect('_tag' in searchNumber).toBe(false);
    const badToken = board.search('', 10, 'not-a-valid-token!!!');
    expect('_tag' in badToken).toBe(true);

    // Subscribe + publish a revision + inspect changes + cursor errors.
    let notified = 0;
    const unsubscribe = board.subscribe(() => {
      notified++;
    });
    const firstCursor = snapshot.cursor;

    clock = 25_000;
    await Effect.runPromise(
      board.publish({
        ...initial,
        state: { ...initial.state, revision: 4, controlsRevision: 4, paused: true },
        observations: {
          ...initial.observations,
          observedAt: 24_000,
          refreshActive: false,
        },
      })
    );
    expect(notified).toBe(1);
    unsubscribe();

    const changes = board.changes(firstCursor);
    expect('_tag' in changes).toBe(false);
    if (!('_tag' in changes)) {
      expect(changes.kind).toBe('changes');
      if (changes.kind === 'changes') expect(changes.batches).toHaveLength(1);
    }
    expect('_tag' in board.changes('invalid-cursor')).toBe(true);
    const wrongScope = Buffer.from(
      JSON.stringify({ scope: 'other-scope', epoch: 'epoch-1', revision: 0 })
    ).toString('base64url');
    const resync = board.changes(wrongScope);
    expect('_tag' in resync).toBe(false);
    if (!('_tag' in resync)) expect(resync.kind).toBe('resync-required');
  }
);

it(
  'projects parked questions, answered/closed questions, manual recovery, landed retirement, dependency handback, and activity coverage',
  capabilityTests,
  async () => {
    const parked = parkedSnapshot(
      pullObservation(100, {
        head,
        headBranch: 'feat/parked',
        base,
        baseBranch: 'main',
        linkedIssues: [1],
      }),
      true
    );
    const stopped = stoppedImplementationSnapshot();
    const issue5 = issueObservation(5, { title: 'Landed Work', pullRequests: [105] });
    const issue6 = issueObservation(6, { title: 'Manual Recovery Work' });
    const issue7 = issueObservation(7, { title: 'Answered Question Work' });
    const issue8 = issueObservation(8, { title: 'Handback Work' });

    const landedJob: Extract<Status, { kind: 'job' }> = {
      kind: 'job',
      controlRevision: 3,
      stageIndex: 2,
      elapsedMs: 9000,
      intent: {
        id: 'job-5',
        issue: 5,
        issueUrl: issue5.url,
        base,
        context: 'Landed',
        branch: 'feat/5',
        createdAt: 1000,
        expectedStage: 'implementation',
      },
      execution: {
        kind: 'unverified',
        threadId: 'thread-5',
        status: 'completed',
        run: { id: 'run-5', ordinal: 2 },
      },
      delivery: {
        stage: 'ci',
        commit: head,
        ready: false,
        landed: true,
        active: false,
        pr: {
          kind: 'found',
          number: 105,
          url: 'https://github.com/rafaeltab/wallpaperdb/pull/105',
          commit: head,
          base: 'main',
          ready: false,
          landed: true,
        },
      },
    };

    const manualRecoveryJob: Extract<Status, { kind: 'job' }> = {
      kind: 'job',
      controlRevision: 4,
      stageIndex: 1,
      elapsedMs: 8000,
      reconciliation: { attempts: 3, limit: 3, migrated: false, revision: 4 },
      intent: {
        id: 'job-6',
        issue: 6,
        issueUrl: issue6.url,
        base,
        context: 'Needs manual recovery',
        branch: 'feat/6',
        createdAt: 1000,
        expectedStage: 'implementation',
      },
      execution: {
        kind: 'found',
        threadId: 'thread-6',
        status: 'idle',
        run: { id: 'run-6', ordinal: 1 },
        worktree: '/tmp/wt-6',
        branch: 'feat/6',
        model: 'gpt-5',
      },
      resume: { index: 1, runId: 'run-6', revision: 4 },
      delivery: {
        stage: 'implementation',
        commit: base,
        ready: false,
        landed: false,
        active: false,
        activity: 'manual-recovery',
        progress: 'Exhausted reconciliation attempts',
      },
    };

    const answeredQuestionJob: Extract<Status, { kind: 'job' }> = {
      kind: 'job',
      controlRevision: 1,
      stageIndex: 0,
      elapsedMs: 4000,
      intent: {
        id: 'job-7',
        issue: 7,
        issueUrl: issue7.url,
        base,
        context: 'Answered question',
        branch: 'feat/7',
        createdAt: 1000,
        expectedStage: 'implementation',
      },
      execution: {
        kind: 'found',
        threadId: 'thread-7',
        status: 'running',
        run: { id: 'run-7', ordinal: 2 },
        answeredQuestions: ['q-7'],
        closedQuestions: ['q-7'],
        manual: { runId: 'run-7' },
        worktree: '/tmp/wt-7',
        branch: 'feat/7',
        model: 'gpt-5',
      },
      delivery: {
        stage: 'implementation',
        commit: base,
        ready: false,
        landed: false,
        active: true,
        activity: 'continuation-pending',
        progress: 'Manual continuation',
      },
    };

    const handbackJob: Extract<Status, { kind: 'job' }> = {
      kind: 'job',
      controlRevision: 1,
      stageIndex: 0,
      elapsedMs: 2000,
      intent: {
        id: 'job-8',
        issue: 8,
        issueUrl: issue8.url,
        base,
        context: 'Dependency handback',
        branch: 'feat/8',
        createdAt: 1000,
        expectedStage: 'implementation',
      },
      execution: {
        kind: 'found',
        threadId: 'thread-8',
        status: 'idle',
        run: { id: 'run-8', ordinal: 1 },
        worktree: '/tmp/wt-8',
        branch: 'feat/8',
        model: 'gpt-5',
      },
      delivery: {
        stage: 'implementation',
        commit: base,
        ready: false,
        landed: false,
        active: false,
        activity: 'dependency-handback',
        handbackRevision: 1,
        progress: 'Handed back',
      },
    };

    const snapshot = baseSnapshot({
      state: {
        revision: 5,
        controlsRevision: 5,
        paused: false,
        concurrency: 2,
        allowance: 5,
        admissions: [
          { issue: 1, base, context: 'Parked' },
          { issue: 2, base, context: 'Stopped' },
          { issue: 5, base, context: 'Landed' },
          { issue: 6, base, context: 'Recovery' },
          { issue: 7, base, context: 'Answered' },
          { issue: 8, base, context: 'Handback' },
        ],
      },
      jobs: [
        ...parked.jobs,
        ...stopped.jobs,
        landedJob,
        manualRecoveryJob,
        answeredQuestionJob,
        handbackJob,
      ],
      localWork: [
        ...parked.localWork,
        ...stopped.localWork,
        {
          intent: manualRecoveryJob.intent,
          control: { revision: 4, cancelled: false, claimed: [0, 1] },
        },
        {
          intent: answeredQuestionJob.intent,
          control: {
            revision: 1,
            cancelled: false,
            claimed: [0],
            answerWait: {
              index: 0,
              run: { id: 'run-6', ordinal: 1 },
              question: { id: 'q-7', text: 'Clarify?', startedAt: 2000 },
              closed: true,
            },
          },
        },
      ],
      observations: {
        state: 'current',
        stale: true,
        observedAt: 9000,
        failedAt: 9500,
        error: 'Rate limited',
        facts: {
          issues: [
            ...(parked.observations.facts?.issues ?? []),
            ...(stopped.observations.facts?.issues ?? []),
            issue5,
            issue6,
            issue7,
            issue8,
          ],
          pullRequests: [
            pullObservation(105, {
              state: 'OPEN',
              head,
              headBranch: 'feat/5',
              base,
              baseBranch: 'main',
              linkedIssues: [5],
            }),
          ],
        },
      },
      planningVerification: { startedAt: 9700 },
      planningActivity: {
        assessment: { outcome: 'no-eligible', observedAt: 9800, startedAt: 9750 },
      },
      planningSafety: {
        maximumAttempts: 3,
        consecutiveModelDeadlineFailures: 3,
        pendingNoticeCount: 1,
        notice: {
          id: 'notice-1',
          version: 1,
          createdAt: 9000,
          acknowledgedAt: null,
          failures: [
            {
              attemptId: 'att-1',
              code: 'model-deadline',
              message: 'Timed out',
              attemptStartedAt: 8000,
              modelHandedOffAt: 8100,
              deadline: 9000,
              failedAt: 9000,
              attemptElapsedMs: 1000,
              modelElapsedMs: 900,
              threadId: 'planner-t1',
              runId: 'planner-r1',
            },
          ],
        },
      },
    });

    const board = await createBoard({ initial: snapshot, now: () => 10_000 });
    const snap = board.snapshot();
    expect(snap.meta.activity?.unresolved.length).toBeGreaterThanOrEqual(1);
    expect(snap.meta.factory.planning?.pendingNoticeCount).toBe(1);
    // Landed inactive item #5 is removed from active canvas cards even though PR #105 metadata still says OPEN.
    expect(snap.entities.items['item:issue:rafaeltab/wallpaperdb/5']).toBeUndefined();
    // Manual recovery item #6 remains visible.
    expect(snap.entities.items['item:issue:rafaeltab/wallpaperdb/6']).toBeDefined();
    // Factory exposes acknowledge-planning-failures action.
    expect(
      Object.values(snap.entities.actions).some((a) => a.kind === 'acknowledge-planning-failures')
    ).toBe(true);
  }
);

it(
  'handles plans, command acceptance, replay, conflicts, preconditions, capacity limits, and uncertain persistence',
  capabilityTests,
  async () => {
    const harness = controlledBoardStore({
      planBases: {
        'plan:attempt-1': {
          boardCursor: 'cursor-0',
          inputVersion: 'v1',
          controlVersion: 'v1',
        },
      },
    });
    const planAttempt: PlanningAttempt = {
      id: 'attempt-1',
      revision: 1,
      startedAt: 5000,
      deadline: 65_000,
      phase: 'succeeded',
      finishedAt: 8000,
      result: {
        kind: 'preview',
        selected: [{ issue: 3, reason: 'Ready next', includeCodeFromIssues: [] }],
        rejected: [{ issue: 4, reason: 'Blocked' }],
        input: {
          issues: [{ number: 3, title: 'Ready Standalone', blockers: [], parents: [] }],
        },
      },
    };
    const attemptStore: AttemptStore = {
      pending: () => Effect.succeed(undefined),
      get: (id) => Effect.succeed(id === 'attempt-1' ? planAttempt : undefined),
      create: () => Effect.succeed(true),
      save: () => Effect.succeed(true),
    };
    const planner: IPlanner = {
      propose: () => Effect.fail(new Unavailable({ operation: 'propose', cause: 'unused' })),
      ownership: () =>
        Effect.succeed({
          requestId: 'attempt-1',
          revision: 1,
          phase: 'succeeded',
          run: { threadId: 'planner-thread', runId: 'planner-run' },
        }),
    };

    const initial = baseSnapshot({
      state: {
        revision: 1,
        controlsRevision: 1,
        paused: false,
        concurrency: 2,
        allowance: 4,
        admissions: [],
      },
      observations: {
        state: 'current',
        stale: false,
        observedAt: 9000,
        facts: {
          issues: [
            issueObservation(3, {
              title: 'Ready Standalone',
              projectStatus: 'Planned',
              evaluation: {
                allowed: true,
                blockersReady: true,
                verifiedAt: 9000,
                prerequisites: [],
              },
            }),
          ],
          pullRequests: [],
        },
      },
    });

    const board = await createBoard({
      initial,
      initialPlan: planAttempt,
      store: harness.store,
      attempts: attemptStore,
      planner,
      now: () => 10_000,
    });

    // Plan details lookup.
    const planDetail = await Effect.runPromise(board.plan('plan:attempt-1'));
    expect(planDetail?.attempt.id).toBe('plan:attempt-1');
    expect(await Effect.runPromise(board.plan('plan:missing'))).toBeUndefined();

    // Find configure action and submit command.
    const configureAction = Object.values(board.snapshot().entities.actions).find(
      (a) => a.kind === 'configure'
    );
    expect(configureAction?.availability.state).toBe('available');
    if (configureAction?.availability.state !== 'available')
      throw new Error('Expected available configure action');

    const cmd: BoardCommand = {
      commandId: '11111111-1111-4111-8111-111111111111',
      actionId: configureAction.id,
      kind: 'configure',
      precondition: configureAction.availability.precondition,
      payload: {
        paused: true,
        concurrency: { kind: 'limited', maximum: 2 },
        admissionAllowance: { kind: 'limited', maximum: 4 },
      },
    };

    // First submit with uncertain accept fails once, then identical retry replays the persisted accepted receipt.
    harness.failNextAccept();
    await expect(Effect.runPromise(board.submit(cmd))).rejects.toThrow();

    const replayAfterUncertain = await Effect.runPromise(board.submit(cmd));
    expect('_tag' in replayAfterUncertain).toBe(false);

    // Mismatched payload with same commandId returns conflict failure.
    const conflict = await Effect.runPromise(
      board.submit({
        ...cmd,
        payload: {
          paused: false,
          concurrency: { kind: 'limited', maximum: 1 },
          admissionAllowance: { kind: 'limited', maximum: 1 },
        },
      })
    );
    expect('_tag' in conflict).toBe(true);

    // Process pending commands and check receipt.
    await Effect.runPromise(board.processPending());
    const receipt = await Effect.runPromise(board.receipt(cmd.commandId));
    expect(receipt?.state).toBe('succeeded');

    // Stale precondition rejects cleanly.
    const stale = await Effect.runPromise(
      board.submit({
        ...cmd,
        commandId: '22222222-2222-4222-8222-222222222222',
        precondition: 'wrong-precondition',
      })
    );
    expect('_tag' in stale).toBe(true);

    // Uncertain claim during processPending leaves command uncertain/recoverable without crashing.
    const cmd3: BoardCommand = {
      ...cmd,
      commandId: '33333333-3333-4333-8333-333333333333',
    };
    await Effect.runPromise(board.submit(cmd3));
    harness.failNextClaim();
    await expect(Effect.runPromise(board.processPending())).rejects.toThrow();

    // CAS save conflict during publish adopts winner.
    harness.rejectNextSave();
    await Effect.runPromise(
      board.publish({
        ...initial,
        state: { ...initial.state, revision: 2, paused: true },
      })
    );
    expect(board.snapshot()).toBeDefined();
  }
);

it(
  'executes ReconciliationResetLive for manual-recovery jobs and rejects stale or occupied resets',
  capabilityTests,
  async () => {
    const recoverySnapshot = baseSnapshot({
      jobs: [
        {
          kind: 'job',
          controlRevision: 3,
          stageIndex: 1,
          elapsedMs: 1000,
          intent: {
            id: 'job-9',
            issue: 9,
            issueUrl: 'https://github.com/rafaeltab/wallpaperdb/issues/9',
            base,
            context: 'Scope',
            branch: 'feat/9',
            createdAt: 100,
            expectedStage: 'implementation',
          },
          execution: {
            kind: 'found',
            threadId: 'thread-9',
            status: 'idle',
            run: { id: 'run-9', ordinal: 1 },
            worktree: '/tmp/wt-9',
            branch: 'feat/9',
            model: 'gpt-5',
          },
          delivery: {
            stage: 'implementation',
            commit: base,
            ready: false,
            landed: false,
            active: false,
            activity: 'manual-recovery',
          },
        },
      ],
      localWork: [
        {
          intent: {
            id: 'job-9',
            issue: 9,
            issueUrl: 'https://github.com/rafaeltab/wallpaperdb/issues/9',
            base,
            context: 'Scope',
            branch: 'feat/9',
            createdAt: 100,
            expectedStage: 'implementation',
          },
          control: { revision: 3, cancelled: false, claimed: [0, 1] },
        },
      ],
    });

    let resumeOutcome: 'job' | 'occupied' | 'rejected' = 'job';
    const layer = ReconciliationResetLive.pipe(
      Layer.provide(
        Layer.succeed(Observations, {
          schedule: () => Effect.succeed(recoverySnapshot),
          refresh: () => Effect.void,
          snapshot: () => Effect.succeed(recoverySnapshot.observations),
        })
      ),
      Layer.provide(
        Layer.succeed(Scheduler, {
          resume: () =>
            Effect.succeed(
              resumeOutcome === 'occupied'
                ? { kind: 'occupied' as const }
                : resumeOutcome === 'rejected'
                  ? { kind: 'rejected' as const }
                  : recoverySnapshot.jobs[0]
            ),
        } as unknown as Scheduler)
      )
    );

    const run = <A, E>(effect: Effect.Effect<A, E, ReconciliationReset>) =>
      Effect.runPromise(Effect.provide(effect, layer));

    const target = await run(Effect.flatMap(ReconciliationReset, (r) => r.target(9)));
    expect(target).toEqual({ jobId: 'job-9', index: 1, runId: 'run-9', revision: 3 });
    expect(await run(Effect.flatMap(ReconciliationReset, (r) => r.target(999)))).toBeUndefined();

    expect(
      await run(
        Effect.flatMap(ReconciliationReset, (r) =>
          r.reset(9, { jobId: 'job-9', index: 1, runId: 'wrong-run', revision: 3 })
        )
      )
    ).toBe('stale');

    if (!target) throw new Error('Expected recovery target');
    expect(await run(Effect.flatMap(ReconciliationReset, (r) => r.reset(9, target)))).toBe('reset');

    resumeOutcome = 'occupied';
    expect(await run(Effect.flatMap(ReconciliationReset, (r) => r.reset(9, target)))).toBe(
      'occupied'
    );

    resumeOutcome = 'rejected';
    expect(await run(Effect.flatMap(ReconciliationReset, (r) => r.reset(9, target)))).toBe('stale');
  }
);

it(
  'projects active review, publication, repair, implementation, recovery, discovery, parked-answer, and T3 refresh activities',
  capabilityTests,
  async () => {
    const issue10 = issueObservation(10, { title: 'Reviewing Issue', pullRequests: [210] });
    const issue11 = issueObservation(11, { title: 'Publishing Issue', pullRequests: [211] });
    const issue12 = issueObservation(12, { title: 'Repairing Issue', pullRequests: [212] });
    const issue13 = issueObservation(13, { title: 'Implementing Issue' });
    const issue14 = issueObservation(14, { title: 'Parked Newer Run' });
    const issue15 = issueObservation(15, { title: 'Ambiguous Pub' });
    const issue16 = issueObservation(16, { title: 'Failed Obs Job' });

    const job10: Extract<Status, { kind: 'job' }> = {
      kind: 'job',
      controlRevision: 1,
      stageIndex: 1,
      elapsedMs: 2000,
      intent: {
        id: 'job-10',
        issue: 10,
        issueUrl: issue10.url,
        base,
        context: 'Review',
        branch: 'feat/10',
        createdAt: 1000,
        expectedStage: 'implementation',
      },
      execution: {
        kind: 'found',
        threadId: 't-10',
        status: 'running',
        run: { id: 'r-10', ordinal: 2, startedAt: 2000 },
        worktree: '/tmp/wt-10',
        branch: 'feat/10',
        model: 'gpt-5',
      },
      delivery: {
        stage: 'review',
        commit: head,
        ready: false,
        landed: false,
        active: true,
        ciRepair: true,
        pr: {
          kind: 'found',
          number: 210,
          url: 'https://github.com/rafaeltab/wallpaperdb/pull/210',
          commit: head,
          ready: false,
          landed: false,
        },
      },
    };
    const job11: Extract<Status, { kind: 'job' }> = {
      kind: 'job',
      controlRevision: 1,
      stageIndex: 2,
      publicationStartedAt: 3000,
      elapsedMs: 3000,
      intent: {
        id: 'job-11',
        issue: 11,
        issueUrl: issue11.url,
        base,
        context: 'Publish',
        branch: 'feat/11',
        createdAt: 1000,
        expectedStage: 'implementation',
      },
      execution: {
        kind: 'found',
        threadId: 't-11',
        status: 'running',
        run: { id: 'r-11', ordinal: 3, startedAt: 3000 },
        worktree: '/tmp/wt-11',
        branch: 'feat/11',
        model: 'gpt-5',
      },
      delivery: {
        stage: 'publication',
        commit: head,
        ready: false,
        landed: false,
        active: true,
        activity: 'repairing',
      },
    };
    const job12: Extract<Status, { kind: 'job' }> = {
      kind: 'job',
      controlRevision: 1,
      stageIndex: 3,
      elapsedMs: 4000,
      intent: {
        id: 'job-12',
        issue: 12,
        issueUrl: issue12.url,
        base,
        context: 'Repair CI',
        branch: 'feat/12',
        createdAt: 1000,
        expectedStage: 'implementation',
      },
      execution: {
        kind: 'found',
        threadId: 't-12',
        status: 'running',
        run: { id: 'r-12', ordinal: 4, startedAt: 4000 },
        worktree: '/tmp/wt-12',
        branch: 'feat/12',
        model: 'gpt-5',
      },
      delivery: {
        stage: 'babysitting',
        commit: head,
        ready: false,
        landed: false,
        active: true,
        ciRepair: true,
        activity: 'repairing',
        pr: {
          kind: 'found',
          number: 212,
          url: 'https://github.com/rafaeltab/wallpaperdb/pull/212',
          commit: head,
          ready: false,
          landed: false,
        },
      },
    };
    const job13: Extract<Status, { kind: 'job' }> = {
      kind: 'job',
      controlRevision: 1,
      stageIndex: 0,
      elapsedMs: 1000,
      intent: {
        id: 'job-13',
        issue: 13,
        issueUrl: issue13.url,
        base,
        context: 'Implement',
        branch: 'feat/13',
        createdAt: 1000,
        expectedStage: 'implementation',
      },
      execution: {
        kind: 'found',
        threadId: 't-13',
        status: 'idle',
        backgroundTasks: 1,
        run: { id: 'r-13', ordinal: 1, startedAt: 1500 },
        worktree: '/tmp/wt-13',
        branch: 'feat/13',
        model: 'gpt-5',
      },
      delivery: {
        stage: 'implementation',
        commit: base,
        ready: false,
        landed: false,
        active: true,
      },
    };
    const job14: Extract<Status, { kind: 'job' }> = {
      kind: 'job',
      controlRevision: 2,
      stageIndex: 0,
      elapsedMs: 2500,
      intent: {
        id: 'job-14',
        issue: 14,
        issueUrl: issue14.url,
        base,
        context: 'Parked newer',
        branch: 'feat/14',
        createdAt: 1000,
        expectedStage: 'implementation',
      },
      execution: {
        kind: 'found',
        threadId: 't-14',
        status: 'idle',
        run: { id: 'r-14-old', ordinal: 1 },
        worktree: '/tmp/wt-14',
        branch: 'feat/14',
        model: 'gpt-5',
      },
      delivery: {
        stage: 'implementation',
        commit: base,
        ready: false,
        landed: false,
        active: false,
        activity: 'awaiting-answer',
      },
    };
    const job15: Extract<Status, { kind: 'job' }> = {
      kind: 'job',
      controlRevision: 1,
      stageIndex: 2,
      elapsedMs: 1500,
      acknowledgement: { stage: 'publication', index: 2, acceptedAt: 4500 },
      intent: {
        id: 'job-15',
        issue: 15,
        issueUrl: issue15.url,
        base,
        context: 'Ambiguous pub',
        branch: 'feat/15',
        createdAt: 1000,
        expectedStage: 'implementation',
      },
      execution: { kind: 'ambiguous' },
      delivery: {
        stage: 'publication',
        commit: head,
        ready: false,
        landed: false,
        active: true,
      },
    };
    const job16: Extract<Status, { kind: 'job' }> = {
      kind: 'job',
      controlRevision: 1,
      stageIndex: 0,
      elapsedMs: 1200,
      intent: {
        id: 'job-16',
        issue: 16,
        issueUrl: issue16.url,
        base,
        context: 'Obs failed',
        branch: 'feat/16',
        createdAt: 1000,
        expectedStage: 'implementation',
      },
      execution: {
        kind: 'found',
        threadId: 't-16',
        status: 'running',
        run: { id: 'r-16', ordinal: 1 },
        worktree: '/tmp/wt-16',
        branch: 'feat/16',
        model: 'gpt-5',
      },
      delivery: {
        stage: 'implementation',
        commit: base,
        ready: false,
        landed: false,
        active: true,
      },
    };

    const snapshot = baseSnapshot({
      state: {
        revision: 1,
        paused: false,
        concurrency: 8,
        allowance: 8,
        admissions: [10, 11, 12, 13, 14, 15, 16].map((issue) => ({
          issue,
          base,
          context: `Issue #${issue}`,
        })),
      },
      jobs: [job10, job11, job12, job13, job14, job15, job16],
      localWork: [
        { intent: job10.intent, control: { revision: 1, cancelled: false, claimed: [0, 1] } },
        { intent: job11.intent, control: { revision: 1, cancelled: false, claimed: [0, 1, 2] } },
        { intent: job12.intent, control: { revision: 1, cancelled: false, claimed: [0, 1, 2, 3] } },
        { intent: job13.intent, control: { revision: 1, cancelled: false, claimed: [0] } },
        {
          intent: job14.intent,
          control: {
            revision: 2,
            cancelled: false,
            claimed: [0],
            answerWait: {
              index: 0,
              run: { id: 'r-14-old', ordinal: 1 },
              closed: true,
              question: { id: 'q-old', text: 'Old?' },
            },
            parked: {
              index: 0,
              run: { id: 'r-14-new', ordinal: 2 },
              question: { id: 'q-new', text: 'New question?', startedAt: 5000 },
            },
          },
        },
        { intent: job15.intent, control: { revision: 1, cancelled: false, claimed: [0, 1, 2] } },
        { intent: job16.intent, control: { revision: 1, cancelled: false, claimed: [0] } },
      ],
      reconciliation: [
        { id: 'rec-1', issue: 10, stage: 'review', startedAt: 6000 },
        { id: 'rec-2', issue: 17, startedAt: 6100 },
      ],
      planningDiscovery: {
        current: [{ id: 'disc-1', startedAt: 6200 }],
        outcome: 'no-ready-matches',
        completedAt: 5000,
      },
      planningActivity: {
        assessment: { outcome: 'no-eligible', startedAt: 9500, observedAt: 9600 },
      },
      threads: {
        state: 'loading',
        stale: false,
        refreshActive: true,
        startedAt: 9700,
        observedAt: 9000,
        facts: {
          environmentId: 'env-1',
          projectId: 'proj-1',
          threads: [
            {
              threadId: 't-closing',
              title: 'Closing ref',
              createdAt: null,
              updatedAt: null,
              status: 'idle',
              branch: null,
              worktree: null,
              associationState: 'evidenced',
              associations: [{ issue: 10, evidence: 'github-closing-reference', observedAt: 9000 }],
              pullRequests: [],
            },
            {
              threadId: 't-conflict',
              title: 'Conflicting',
              createdAt: null,
              updatedAt: null,
              status: 'idle',
              branch: null,
              worktree: null,
              associationState: 'conflicting',
              pullRequests: [],
            },
            {
              threadId: 't-absent',
              title: 'Absent',
              createdAt: null,
              updatedAt: null,
              status: 'idle',
              branch: null,
              worktree: null,
              associationState: 'absent',
              pullRequests: [],
            },
          ],
        },
      },
      planningSafety: {
        maximumAttempts: 3,
        consecutiveModelDeadlineFailures: 1,
        pendingNoticeCount: 1,
        notice: {
          id: 'notice-thread',
          version: 1,
          createdAt: 8000,
          acknowledgedAt: null,
          failures: [
            {
              attemptId: 'att-thread',
              code: 'model-deadline',
              message: 'Timeout',
              attemptStartedAt: 7000,
              modelHandedOffAt: 7100,
              deadline: 8000,
              failedAt: 8000,
              attemptElapsedMs: 1000,
              modelElapsedMs: 900,
              threadId: 't-retained-planner',
              runId: 'r-retained-planner',
            },
          ],
        },
      },
      observations: {
        state: 'current',
        stale: false,
        observedAt: 9000,
        items: {
          'job:job-16': {
            generation: 1,
            sequence: 1,
            attemptedAt: 9500,
            failedAt: 9500,
            error: 'boom',
          },
        },
        facts: {
          issues: [issue10, issue11, issue12, issue13, issue14, issue15, issue16],
          pullRequests: [],
        },
      },
    });

    const board = await createBoard({ initial: snapshot, now: () => 10_000 });
    const activity = board.snapshot().meta.activity;
    expect(activity).toBeDefined();
    const categories = new Set(activity?.items.map((item) => item.category));
    expect(categories.has('reviewing')).toBe(true);
    expect(categories.has('publishing')).toBe(true);
    expect(categories.has('implementing')).toBe(true);
    expect(categories.has('waiting-for-answers')).toBe(true);
    expect(categories.has('recovering')).toBe(true);
    expect(categories.has('gathering-planning-context')).toBe(true);
    expect(categories.has('refreshing-t3')).toBe(true);
    expect(board.snapshot().entities.threads['thread:env-1/t-retained-planner']).toBeDefined();

    // Update discovery to completed with no-ready-matches, then observe newer ready match.
    await Effect.runPromise(
      board.publish({
        ...snapshot,
        planningDiscovery: {
          current: [],
          outcome: 'no-ready-matches',
          completedAt: 8000,
        },
      })
    );
    expect(
      board.snapshot().meta.activity?.admissionReasons.some((r) => r.code === 'no-ready-matches')
    ).toBe(false);
  }
);

it(
  'projects unmanaged PR cards, review/check edge cases, prerequisite proofs, retention, and historical plans',
  capabilityTests,
  async () => {
    const reviewer = {
      id: 'U9',
      login: 'rev',
      name: 'Rev',
      avatarUrl: null,
      url: 'https://github.com/rev',
    };
    const issue20 = issueObservation(20, {
      title: 'Prereq Open No PR',
      projectStatus: 'Planned',
      author: 'rafaeltab',
      pullRequests: [],
    });
    const issue21 = issueObservation(21, {
      title: 'Prereq Merged',
      open: false,
      projectStatus: 'Done',
      pullRequests: [321],
    });
    const issue22 = issueObservation(22, {
      title: 'Blocked By 20',
      projectStatus: 'Planned',
      author: 'untrusted',
      blockers: [20],
      parents: [21],
      evaluation: {
        allowed: false,
        blockersReady: false,
        verifiedAt: 9000,
        prerequisites: [],
      },
    });
    const issue23 = issueObservation(23, {
      title: 'Satisfied By Merged 21',
      projectStatus: 'Planned',
      author: 'rafaeltab',
      blockers: [21],
      evaluation: {
        allowed: true,
        blockersReady: true,
        verifiedAt: 9000,
        prerequisites: [{ issue: 21, pr: 321, commit: head, basis: 'verified-landed' }],
      },
    });
    const issue24 = issueObservation(24, {
      title: 'No Evaluation Yet',
      projectStatus: 'Planned',
      author: 'rafaeltab',
      blockers: [],
      evaluation: undefined,
    });
    const issue25 = issueObservation(25, {
      title: 'No Evaluation With Blocker',
      projectStatus: 'Planned',
      author: undefined,
      blockers: [20],
      evaluation: undefined,
    });

    const prDraft = pullObservation(301, {
      draft: true,
      head,
      headBranch: 'feat/draft',
      base,
      baseBranch: 'main',
      linkedIssues: [],
      review: 'UNKNOWN',
      reviewersComplete: true,
      reviewers: [],
      ci: 'PENDING',
      checkRuns: [],
      mergeability: 'UNKNOWN',
    });
    const prOpenOutdated = pullObservation(302, {
      draft: false,
      head: nextHead,
      headBranch: 'feat/open',
      base,
      baseBranch: 'main',
      linkedIssues: [],
      review: 'UNKNOWN',
      reviewersComplete: true,
      reviewers: [{ user: reviewer, state: 'approved', submittedAt: '2026-01-01T00:00:00Z', head }],
      ci: 'SUCCESS',
      evidenceHead: head,
      checkRuns: [
        {
          id: 'cr-old',
          name: 'unit',
          state: 'passed',
          url: null,
          head: nextHead,
          startedAt: null,
          completedAt: null,
        },
      ],
      mergeability: 'MERGEABLE',
    });
    const prNeedsReview = pullObservation(303, {
      draft: false,
      head,
      headBranch: 'feat/needs-review',
      base,
      baseBranch: 'main',
      linkedIssues: [],
      review: 'REVIEW_REQUIRED',
      reviewersComplete: false,
      reviewers: [],
      ci: 'FAILURE',
      checkRuns: [
        {
          id: 'cr-fail',
          name: 'unit',
          state: 'failed',
          url: null,
          head,
          startedAt: null,
          completedAt: null,
        },
      ],
      mergeability: 'MERGEABLE',
    });
    const prMerged = pullObservation(321, {
      state: 'MERGED',
      head,
      headBranch: 'feat/21',
      base,
      baseBranch: 'main',
      linkedIssues: [21],
      review: 'APPROVED',
      ci: 'SUCCESS',
      landing: { commit: head },
    });

    const historicalAttempt: PlanningAttempt = {
      id: 'hist-1',
      revision: 1,
      startedAt: 1000,
      deadline: 60_000,
      phase: 'handoff',
      finishedAt: 5000,
      result: {
        kind: 'stale',
        selected: [],
        rejected: [],
        input: { issues: [] },
      },
    };
    const attemptStore: AttemptStore = {
      pending: () => Effect.succeed(undefined),
      get: (id) => Effect.succeed(id === 'hist-1' ? historicalAttempt : undefined),
      create: () => Effect.succeed(true),
      save: () => Effect.succeed(true),
    };
    const planner: IPlanner = {
      propose: () => Effect.fail(new Unavailable({ operation: 'propose', cause: 'unused' })),
      ownership: () =>
        Effect.succeed({
          requestId: 'hist-1',
          revision: 1,
          phase: 'running',
          retired: false,
          run: { threadId: 't-hist', runId: 'r-hist' },
        }),
    };

    const initial = baseSnapshot({
      observations: {
        state: 'current',
        stale: false,
        observedAt: 9000,
        facts: {
          issues: [issue20, issue21, issue22, issue23, issue24, issue25],
          pullRequests: [prDraft, prOpenOutdated, prNeedsReview, prMerged],
          verifiedPrBases: [{ base: 301, tip: 302 }],
        },
      },
    });

    const board = await createBoard({
      initial,
      attempts: attemptStore,
      planner,
      now: () => 10_000,
    });
    const snap = board.snapshot();
    expect(snap.entities.pullRequests['pr:rafaeltab/wallpaperdb/301'].checks.state).toBe('known');
    expect(snap.entities.pullRequests['pr:rafaeltab/wallpaperdb/302'].reviews).toMatchObject({
      state: 'known',
      value: { state: 'outdated' },
    });

    // Historical plan with unfinished launch becomes phase 'uncertain'.
    const historical = await Effect.runPromise(board.plan('plan:hist-1'));
    expect(historical?.attempt.phase).toBe('uncertain');

    // Re-publish with a newer observedAt to exercise retainFacts / retainRelationship / readiness retention.
    await Effect.runPromise(
      board.publish({
        ...initial,
        observations: { ...initial.observations, observedAt: 11_000 },
      })
    );
    expect(board.changes(board.snapshot().cursor)).toEqual({
      kind: 'unchanged',
      cursor: board.snapshot().cursor,
    });
  }
);

it(
  'enforces command capacity, stale-action rejection, execution failure uncertainty, and claim recovery',
  capabilityTests,
  async () => {
    const harness = controlledBoardStore();
    let failExecution = false;
    const initial = baseSnapshot({
      state: {
        revision: 1,
        controlsRevision: 1,
        paused: false,
        concurrency: 2,
        allowance: 4,
        admissions: [],
      },
      observations: {
        state: 'current',
        stale: false,
        observedAt: 9000,
        facts: { issues: [], pullRequests: [] },
      },
    });
    const board = await createBoard({
      initial,
      store: harness.store,
      now: () => 10_000,
      execute: () =>
        failExecution
          ? Effect.fail(new Unavailable({ operation: 'exec', cause: 'down' }))
          : Effect.succeed({ state: 'succeeded' as const, result: null, reasons: [] }),
    });

    const configureAction = Object.values(board.snapshot().entities.actions).find(
      (a) => a.kind === 'configure'
    );
    if (configureAction?.availability.state !== 'available')
      throw new Error('Expected configure action');

    // Submit a command, fail claim once (recording running in store), then processPending resolves it as uncertain.
    const uncertainCmd: BoardCommand = {
      commandId: '44444444-4444-4444-8444-444444444444',
      actionId: configureAction.id,
      kind: 'configure',
      precondition: configureAction.availability.precondition,
      payload: {
        paused: true,
        concurrency: { kind: 'limited', maximum: 2 },
        admissionAllowance: { kind: 'limited', maximum: 4 },
      },
    };
    await Effect.runPromise(board.submit(uncertainCmd));
    harness.failNextClaim();
    await expect(Effect.runPromise(board.processPending())).rejects.toThrow();
    await Effect.runPromise(board.processPending());
    expect((await Effect.runPromise(board.receipt(uncertainCmd.commandId)))?.state).toBe(
      'uncertain'
    );

    // Execution failure produces an uncertain receipt.
    failExecution = true;
    const failCmd: BoardCommand = {
      ...uncertainCmd,
      commandId: '55555555-5555-4555-8555-555555555555',
    };
    await Effect.runPromise(board.submit(failCmd));
    await Effect.runPromise(board.processPending());
    expect((await Effect.runPromise(board.receipt(failCmd.commandId)))?.state).toBe('uncertain');

    // Stale action before execution rejects cleanly.
    failExecution = false;
    const staleCmd: BoardCommand = {
      ...uncertainCmd,
      commandId: '66666666-6666-4666-8666-666666666666',
    };
    await Effect.runPromise(board.submit(staleCmd));
    await Effect.runPromise(
      board.publish({
        ...initial,
        state: { ...initial.state, revision: 2, controlsRevision: 2, paused: true },
      })
    );
    await Effect.runPromise(board.processPending());
    expect((await Effect.runPromise(board.receipt(staleCmd.commandId)))?.state).toBe('rejected');

    // Fill 64 outstanding commands to trigger command-capacity limit.
    const nextAction = Object.values(board.snapshot().entities.actions).find(
      (a) => a.kind === 'configure'
    );
    if (nextAction?.availability.state !== 'available')
      throw new Error('Expected configure action');
    for (let i = 0; i < 64; i++) {
      const result = await Effect.runPromise(
        board.submit({
          commandId: `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`,
          actionId: nextAction.id,
          kind: 'configure',
          precondition: nextAction.availability.precondition,
          payload: {
            paused: false,
            concurrency: { kind: 'limited', maximum: 2 },
            admissionAllowance: { kind: 'limited', maximum: 4 },
          },
        })
      );
      expect('_tag' in result).toBe(false);
    }
    const overCapacity = await Effect.runPromise(
      board.submit({
        commandId: '99999999-9999-4999-8999-999999999999',
        actionId: nextAction.id,
        kind: 'configure',
        precondition: nextAction.availability.precondition,
        payload: {
          paused: false,
          concurrency: { kind: 'limited', maximum: 2 },
          admissionAllowance: { kind: 'limited', maximum: 4 },
        },
      })
    );
    expect('_tag' in overCapacity && overCapacity.reason).toBe('command-capacity');
  }
);

it(
  'covers checkStatus, managed rebase comparisons, branching/cyclic stacks, permissions blocking, readiness retention, and startup restoration',
  capabilityTests,
  async () => {
    const issue30 = issueObservation(30, {
      title: 'Verified unmerged ok',
      projectStatus: 'Planned',
      parents: [31],
      blockers: [31],
      evaluation: {
        allowed: true,
        blockersReady: true,
        verifiedAt: 9000,
        prerequisites: [
          {
            issue: 31,
            pr: 401,
            commit: head,
            parent: base,
            prBase: 'main',
            basis: 'verified-unmerged',
          },
        ],
      },
    });
    const issue31 = issueObservation(31, {
      title: 'Prereq 31',
      projectStatus: 'In Progress',
      pullRequests: [401],
    });
    const issue32 = issueObservation(32, {
      title: 'Mismatched prereq',
      projectStatus: 'Planned',
      blockers: [31],
      evaluation: {
        allowed: true,
        blockersReady: true,
        verifiedAt: 9000,
        prerequisites: [
          {
            issue: 31,
            pr: 401,
            commit: head,
            parent: nextHead,
            prBase: 'main',
            basis: 'verified-unmerged',
          },
        ],
      },
    });
    const issue33 = issueObservation(33, {
      title: 'Reviewing no PR',
      projectStatus: 'In Progress',
    });
    const issue34 = issueObservation(34, {
      title: 'Cancelled & manual & queued repair',
      projectStatus: 'In Progress',
    });
    const issue35 = issueObservation(35, {
      title: 'Parked only',
      projectStatus: 'In Progress',
    });
    const issue36 = issueObservation(36, {
      title: 'Ready completed job',
      projectStatus: 'In Progress',
      pullRequests: [406],
    });

    const pr401 = pullObservation(401, {
      head,
      evidenceHead: head,
      headBranch: 'feat/31',
      base,
      baseBranch: 'main',
      linkedIssues: [31],
      ci: 'SUCCESS',
      review: 'APPROVED',
      checkRuns: [
        {
          id: 'c1',
          name: 'build',
          state: 'passed',
          url: null,
          head,
          startedAt: null,
          completedAt: null,
        },
        {
          id: 'c2',
          name: 'codecov/patch',
          state: 'failed',
          url: null,
          head,
          startedAt: null,
          completedAt: null,
        },
      ],
    });
    const pr402 = pullObservation(402, {
      head: nextHead,
      evidenceHead: nextHead,
      headBranch: 'feat/402',
      base: head,
      baseBranch: 'feat/31',
      ci: 'PENDING',
      review: 'REVIEW_REQUIRED',
      checkRuns: [
        {
          id: 'c3',
          name: 'build',
          state: 'queued',
          url: null,
          head: nextHead,
          startedAt: null,
          completedAt: null,
        },
      ],
    });
    const pr403 = pullObservation(403, {
      head: nextHead,
      evidenceHead: nextHead,
      headBranch: 'feat/403',
      base: head,
      baseBranch: 'feat/31',
      ci: 'FAILURE',
      review: 'UNKNOWN',
      checkRuns: [
        {
          id: 'c4',
          name: 'unit',
          state: 'failed',
          url: null,
          head: nextHead,
          startedAt: null,
          completedAt: null,
        },
      ],
    });
    const pr404 = pullObservation(404, {
      head,
      evidenceHead: head,
      headBranch: 'feat/404',
      base,
      baseBranch: 'main',
      ci: 'PENDING',
      checkRuns: [],
    });
    const pr405 = pullObservation(405, {
      head,
      evidenceHead: head,
      headBranch: 'feat/405',
      base,
      baseBranch: 'main',
      ci: 'UNKNOWN',
      checkRuns: [
        {
          id: 'c5',
          name: 'unknown-check',
          state: 'unknown',
          url: null,
          head,
          startedAt: null,
          completedAt: null,
        },
      ],
    });
    const pr406 = pullObservation(406, {
      head,
      evidenceHead: head,
      headBranch: 'feat/36',
      base,
      baseBranch: 'main',
      linkedIssues: [36],
      ci: 'SUCCESS',
      review: 'APPROVED',
      mergeability: 'MERGEABLE',
      checkRuns: [
        {
          id: 'c6',
          name: 'build',
          state: 'passed',
          url: null,
          head,
          startedAt: null,
          completedAt: null,
        },
      ],
    });

    const job33: Extract<Status, { kind: 'job' }> = {
      kind: 'job',
      controlRevision: 1,
      stageIndex: 1,
      elapsedMs: 1000,
      intent: {
        id: 'job-33',
        issue: 33,
        issueUrl: issue33.url,
        base,
        context: 'Review no PR',
        branch: 'feat/33',
        createdAt: 1000,
        expectedStage: 'implementation',
      },
      execution: {
        kind: 'found',
        threadId: 't-33',
        status: 'running',
        worktree: '/tmp/wt-33',
        branch: 'feat/33',
        model: 'gpt-5',
      },
      delivery: {
        stage: 'review',
        commit: head,
        ready: false,
        landed: false,
        active: true,
      },
    };
    const job34: Extract<Status, { kind: 'job' }> = {
      kind: 'job',
      controlRevision: 1,
      stageIndex: 0,
      elapsedMs: 1000,
      intent: {
        id: 'job-34',
        issue: 34,
        issueUrl: issue34.url,
        base,
        context: 'Manual',
        branch: 'feat/34',
        createdAt: 1000,
        expectedStage: 'implementation',
      },
      execution: {
        kind: 'found',
        threadId: 't-34',
        status: 'queued',
        manual: { runId: 'r-manual' },
        worktree: '/tmp/wt-34',
        branch: 'feat/34',
        model: 'gpt-5',
      },
      delivery: {
        stage: 'implementation',
        commit: base,
        ready: false,
        landed: false,
        active: true,
        ciRepair: true,
      },
    };
    const job35: Extract<Status, { kind: 'job' }> = {
      kind: 'job',
      controlRevision: 1,
      stageIndex: 0,
      elapsedMs: 1000,
      intent: {
        id: 'job-35',
        issue: 35,
        issueUrl: issue35.url,
        base,
        context: 'Parked only',
        branch: 'feat/35',
        createdAt: 1000,
        expectedStage: 'implementation',
      },
      execution: {
        kind: 'found',
        threadId: 't-35',
        status: 'idle',
        run: { id: 'r-35', ordinal: 1 },
        worktree: '/tmp/wt-35',
        branch: 'feat/35',
        model: 'gpt-5',
      },
      delivery: {
        stage: 'implementation',
        commit: base,
        ready: false,
        landed: false,
        active: false,
        activity: 'awaiting-answer',
      },
    };
    const job36: Extract<Status, { kind: 'job' }> = {
      kind: 'job',
      controlRevision: 2,
      elapsedMs: 1000,
      resume: { index: 2, questionId: 'q-36' },
      intent: {
        id: 'job-36',
        issue: 36,
        issueUrl: issue36.url,
        base,
        context: 'Ready job',
        branch: 'feat/36',
        createdAt: 1000,
        expectedStage: 'implementation',
      },
      execution: {
        kind: 'found',
        threadId: 't-36',
        status: 'completed',
        run: { id: 'r-36', ordinal: 3 },
        worktree: '/tmp/wt-36',
        branch: 'feat/36',
        model: 'gpt-5',
      },
      delivery: {
        stage: 'ci',
        commit: head,
        ready: true,
        landed: false,
        active: false,
        pr: {
          kind: 'found',
          number: 406,
          url: pr406.url,
          commit: head,
          base: 'main',
          ready: true,
          landed: false,
        },
      },
    };
    const job37Cancelled: Extract<Status, { kind: 'job' }> = {
      kind: 'job',
      controlRevision: 1,
      stageIndex: 0,
      elapsedMs: 500,
      cancelled: true,
      intent: {
        id: 'job-37',
        issue: 37,
        issueUrl: 'https://github.com/rafaeltab/wallpaperdb/issues/37',
        base,
        context: 'Cancelled',
        branch: 'feat/37',
        createdAt: 1000,
        expectedStage: 'implementation',
      },
      execution: { kind: 'absent' },
    };

    const snapshot = baseSnapshot({
      state: {
        revision: 1,
        controlsRevision: 1,
        paused: false,
        concurrency: 4,
        allowance: 8,
        ignoredCiChecks: ['codecov/patch'],
        admissions: [
          { issue: 31, base, context: 'Prereq' },
          { issue: 33, base, context: 'Review' },
          { issue: 34, base, context: 'Manual' },
          { issue: 35, base, context: 'Parked' },
          { issue: 36, base, context: 'Ready' },
          { issue: 37, base, context: 'Cancelled' },
        ],
        actions: [
          {
            state: 'published',
            action: {
              id: 'rebase-404',
              kind: 'rebase',
              reason: 'Managed rebase for 404',
              dependsOn: [],
              topic: { kind: 'pr', pr: 404, head: nextHead },
              destination: { kind: 'branch', branch: 'main' },
            },
            result: {
              kind: 'published-pr',
              pr: 404,
              url: pr404.url,
              head,
              rebase: {
                branch: 'feat/404',
                previousTarget: 'main',
                target: 'main',
                previousHead: nextHead,
                onto: base,
                previousChecks: [],
              },
            },
          },
        ],
      },
      jobs: [job33, job34, job35, job36, job37Cancelled],
      localWork: [
        { intent: job33.intent, control: { revision: 1, cancelled: false, claimed: [0, 1] } },
        { intent: job34.intent, control: { revision: 1, cancelled: false, claimed: [0] } },
        {
          intent: job35.intent,
          control: {
            revision: 1,
            cancelled: false,
            claimed: [0],
            parked: { index: 0, question: { id: 'q-35', text: 'Need input?' } },
          },
        },
        { intent: job36.intent, control: { revision: 2, cancelled: false, claimed: [0, 1, 2] } },
        { intent: job37Cancelled.intent, control: { revision: 1, cancelled: true, claimed: [0] } },
      ],
      permissions: {
        automationBlocked: true,
        checks: [],
      },
      observations: {
        state: 'current',
        stale: false,
        observedAt: 9000,
        facts: {
          issues: [issue30, issue31, issue32, issue33, issue34, issue35, issue36],
          pullRequests: [pr401, pr402, pr403, pr404, pr405, pr406],
          verifiedPrBases: [
            { base: 401, tip: 402 },
            { base: 401, tip: 403 },
            { base: 404, tip: 405 },
            { base: 405, tip: 404 },
          ],
        },
      },
    });

    const harness = controlledBoardStore();
    const board = await createBoard({ initial: snapshot, store: harness.store, now: () => 10_000 });
    const snap = board.snapshot();
    expect(snap.meta.diagnostics.some((d) => d.code === 'cyclic-stack')).toBe(true);
    expect(snap.entities.pullRequests['pr:rafaeltab/wallpaperdb/401'].checks).toMatchObject({
      state: 'known',
      value: { state: 'passed' },
    });
    expect(snap.entities.pullRequests['pr:rafaeltab/wallpaperdb/402'].checks).toMatchObject({
      state: 'known',
      value: { state: 'pending' },
    });
    expect(snap.entities.pullRequests['pr:rafaeltab/wallpaperdb/403'].checks).toMatchObject({
      state: 'known',
      value: { state: 'failed' },
    });
    expect(snap.entities.pullRequests['pr:rafaeltab/wallpaperdb/404'].checks).toMatchObject({
      state: 'known',
      value: { state: 'pending' },
    });
    expect(snap.entities.pullRequests['pr:rafaeltab/wallpaperdb/405'].checks).toMatchObject({
      state: 'known',
      value: { state: 'unknown' },
    });

    // Re-publish with a new relationship of each kind (parent, issue-pr, pr-base) to cover retainRelationship for newly added edges.
    const existingFacts = snapshot.observations.facts ?? { issues: [], pullRequests: [] };
    await Effect.runPromise(
      board.publish({
        ...snapshot,
        localWork: [
          ...snapshot.localWork.filter((w) => w.intent?.issue !== 34),
          {
            intent: job34.intent,
            control: {
              revision: 2,
              cancelled: false,
              claimed: [0],
              answerWait: {
                index: 0,
                run: { id: 'r-34-newer', ordinal: 2 },
                question: { id: 'q-34-old', text: 'Stale?' },
              },
            },
          },
        ],
        jobs: [
          ...snapshot.jobs.filter((j) => j.kind !== 'job' || j.intent.issue !== 34),
          {
            ...job34,
            execution: {
              kind: 'found',
              threadId: 't-34',
              status: 'running',
              run: { id: 'r-34-older', ordinal: 1 },
              worktree: '/tmp/wt-34',
              branch: 'feat/34',
              model: 'gpt-5',
            },
          },
        ],
        observations: {
          ...snapshot.observations,
          observedAt: 12_000,
          facts: {
            ...existingFacts,
            issues: [
              ...existingFacts.issues,
              issueObservation(39, {
                title: 'New child',
                parents: [31],
                pullRequests: [407],
              }),
            ],
            pullRequests: [
              ...existingFacts.pullRequests,
              pullObservation(407, {
                head,
                evidenceHead: head,
                headBranch: 'feat/39',
                base,
                baseBranch: 'main',
                linkedIssues: [39],
              }),
            ],
            verifiedPrBases: [...(existingFacts.verifiedPrBases ?? []), { base: 406, tip: 407 }],
          },
        },
      })
    );

    // Restore a second board from an older persisted BoardRecord missing planningNoticeTarget/retryTargets.
    const stored = await Effect.runPromise(harness.store.read());
    expect(stored).toBeDefined();
    if (!stored) throw new Error('Expected stored board');
    const legacyHarness = controlledBoardStore({
      record: {
        snapshot: stored.snapshot,
        inputVersion: stored.inputVersion,
        details: stored.details,
        history: stored.history,
      },
    });
    const restoredBoard = await createBoard({
      initial: snapshot,
      store: legacyHarness.store,
      now: () => 12_000,
    });
    expect(restoredBoard.snapshot().scopeId).toBe('board-test');

    // Also test accept returning false without a winner (ledger-unavailable / action-changed)
    // and uncertainAccept where store did not persist the command.
    let rejectAcceptWithoutSaving = false;
    let failAcceptWithoutSaving = false;
    const customStore: BoardStore = {
      ...harness.store,
      accept: (record) => {
        if (failAcceptWithoutSaving) {
          failAcceptWithoutSaving = false;
          return Effect.fail(new Unavailable({ operation: 'accept', cause: 'dropped' }));
        }
        if (rejectAcceptWithoutSaving) {
          rejectAcceptWithoutSaving = false;
          return Effect.succeed(false);
        }
        return harness.store.accept(record);
      },
    };
    const board2 = await createBoard({
      initial: baseSnapshot({
        state: {
          revision: 1,
          controlsRevision: 1,
          paused: false,
          concurrency: 2,
          allowance: 4,
          admissions: [],
        },
        observations: {
          state: 'current',
          stale: false,
          observedAt: 9000,
          facts: { issues: [], pullRequests: [] },
        },
      }),
      store: customStore,
      now: () => 10_000,
    });
    const cfg = Object.values(board2.snapshot().entities.actions).find(
      (a) => a.kind === 'configure'
    );
    if (cfg?.availability.state !== 'available') throw new Error('Expected configure action');
    rejectAcceptWithoutSaving = true;
    const unavailable = await Effect.runPromise(
      board2.submit({
        commandId: '77777777-7777-4777-8777-777777777777',
        actionId: cfg.id,
        kind: 'configure',
        precondition: cfg.availability.precondition,
        payload: {
          paused: true,
          concurrency: { kind: 'limited', maximum: 2 },
          admissionAllowance: { kind: 'limited', maximum: 4 },
        },
      })
    );
    expect('_tag' in unavailable && unavailable.reason).toBe('ledger-unavailable');

    failAcceptWithoutSaving = true;
    await expect(
      Effect.runPromise(
        board2.submit({
          commandId: '88888888-8888-4888-8888-888888888888',
          actionId: cfg.id,
          kind: 'configure',
          precondition: cfg.availability.precondition,
          payload: {
            paused: true,
            concurrency: { kind: 'limited', maximum: 2 },
            admissionAllowance: { kind: 'limited', maximum: 4 },
          },
        })
      )
    ).rejects.toThrow();
    await Effect.runPromise(board2.processPending());
    expect(
      await Effect.runPromise(board2.receipt('88888888-8888-4888-8888-888888888888'))
    ).toBeUndefined();

    // Cover retry, acknowledge-planning-failures, preview-plan, and finish-retry paths in submit/preparePending.
    let failFinishOnce = false;
    let failClaimWithoutSaving = false;
    let rejectRetryAccept = false;
    const actionHarness = controlledBoardStore();
    const actionStore: BoardStore = {
      ...actionHarness.store,
      accept: (record) => {
        if (rejectRetryAccept && record.request.kind === 'retry') {
          rejectRetryAccept = false;
          return Effect.succeed(false);
        }
        return actionHarness.store.accept(record);
      },
      claim: (record) => {
        if (failClaimWithoutSaving) {
          failClaimWithoutSaving = false;
          return Effect.fail(new Unavailable({ operation: 'claim', cause: 'dropped' }));
        }
        return actionHarness.store.claim(record);
      },
      finish: (record) => {
        if (failFinishOnce) {
          failFinishOnce = false;
          return Effect.fail(new Unavailable({ operation: 'finish', cause: 'transient' }));
        }
        return actionHarness.store.finish(record);
      },
    };
    const issue38 = issueObservation(38, {
      title: 'Retryable Issue',
      projectStatus: 'In Progress',
    });
    const retryJob38: Extract<Status, { kind: 'job' }> = {
      kind: 'job',
      controlRevision: 1,
      stageIndex: 0,
      elapsedMs: 1000,
      intent: {
        id: 'job-38',
        issue: 38,
        issueUrl: issue38.url,
        base,
        context: 'Retryable',
        branch: 'feat/38',
        createdAt: 1000,
        expectedStage: 'implementation',
      },
      execution: {
        kind: 'found',
        threadId: 't-38',
        status: 'failed',
        run: { id: 'r-38', ordinal: 1 },
        worktree: '/tmp/wt-38',
        branch: 'feat/38',
        model: 'gpt-5',
      },
      retry: {
        index: 0,
        attempt: 1,
        runId: 'r-38',
        threadId: 't-38',
        revision: 1,
        base,
      },
    };
    const actionBoard = await createBoard({
      initial: baseSnapshot({
        state: {
          revision: 1,
          controlsRevision: 1,
          paused: false,
          concurrency: 2,
          allowance: 4,
          admissions: [{ issue: 38, base, context: 'Retryable' }],
        },
        jobs: [retryJob38],
        localWork: [
          { intent: retryJob38.intent, control: { revision: 1, cancelled: false, claimed: [0] } },
        ],
        planningSafety: {
          maximumAttempts: 3,
          consecutiveModelDeadlineFailures: 3,
          pendingNoticeCount: 1,
          notice: {
            id: 'notice-ack',
            version: 1,
            createdAt: 8000,
            acknowledgedAt: null,
            failures: [
              {
                attemptId: 'att-ack',
                code: 'model-deadline',
                message: 'Timed out',
                attemptStartedAt: 7000,
                modelHandedOffAt: 7100,
                deadline: 8000,
                failedAt: 8000,
                attemptElapsedMs: 1000,
                modelElapsedMs: 900,
                threadId: null,
                runId: null,
              },
            ],
          },
        },
        observations: {
          state: 'current',
          stale: false,
          observedAt: 9000,
          facts: { issues: [issue38], pullRequests: [] },
        },
      }),
      store: actionStore,
      now: () => 10_000,
    });
    const allActions = Object.values(actionBoard.snapshot().entities.actions);
    const retryAction = allActions.find((a) => a.kind === 'retry');
    const ackAction = allActions.find((a) => a.kind === 'acknowledge-planning-failures');
    const previewAction = allActions.find((a) => a.kind === 'preview-plan');
    if (
      retryAction?.availability.state !== 'available' ||
      ackAction?.availability.state !== 'available' ||
      previewAction?.availability.state !== 'available'
    )
      throw new Error('Expected retry, acknowledge, and preview-plan actions');

    // Retry accept returning false reports action-changed.
    rejectRetryAccept = true;
    const claimedRetry = await Effect.runPromise(
      actionBoard.submit({
        commandId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1',
        actionId: retryAction.id,
        kind: 'retry',
        precondition: retryAction.availability.precondition,
        payload: {},
      })
    );
    expect('_tag' in claimedRetry && claimedRetry.reason).toBe('action-changed');

    // Submit retry, ack, and preview-plan; fail finish once so preparePending retries persistence of completed outcome.
    expect(
      '_tag' in
        (await Effect.runPromise(
          actionBoard.submit({
            commandId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2',
            actionId: retryAction.id,
            kind: 'retry',
            precondition: retryAction.availability.precondition,
            payload: {},
          })
        ))
    ).toBe(false);
    expect(
      '_tag' in
        (await Effect.runPromise(
          actionBoard.submit({
            commandId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa3',
            actionId: ackAction.id,
            kind: 'acknowledge-planning-failures',
            precondition: ackAction.availability.precondition,
            payload: {},
          })
        ))
    ).toBe(false);
    expect(
      '_tag' in
        (await Effect.runPromise(
          actionBoard.submit({
            commandId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa4',
            actionId: previewAction.id,
            kind: 'preview-plan',
            precondition: previewAction.availability.precondition,
            payload: {},
          })
        ))
    ).toBe(false);

    failClaimWithoutSaving = true;
    await expect(Effect.runPromise(actionBoard.processPending())).rejects.toThrow();
    failFinishOnce = true;
    await expect(Effect.runPromise(actionBoard.processPending())).rejects.toThrow();
    await Effect.runPromise(actionBoard.processPending());
    expect(
      (await Effect.runPromise(actionBoard.receipt('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2')))?.state
    ).toBe('succeeded');
  }
);
