import { Effect } from 'effect';
import { expect, it, vi } from 'vitest';
import { factoryServer, type FactoryV2Snapshot } from '../src/http/index.js';
import {
  makeBoard,
  BoardStore,
  BoardCommands,
  type Board,
  type BoardRecord,
  type CommandRecord,
} from '../src/capabilities/board/index.js';
import { Time, Unavailable } from '../src/capabilities/job/index.js';
import { liveV2Data } from '../src/http/index.js';
import type { ScheduleSnapshot } from '../src/capabilities/observe/index.js';
import { AttemptStore, IPlanner, type PlanningAttempt } from '../src/capabilities/plan/index.js';
import { requireFixture } from './fixtures/required.js';
import {
  capabilityTests,
  drivingAdapterIntegrationTests,
  drivingAdapterUnitTests,
} from './helpers/tags.js';

const initial: ScheduleSnapshot = {
  state: { revision: -1, paused: true, concurrency: 1, allowance: 3, admissions: [] },
  jobs: [],
  localWork: [],
  observations: { state: 'initial', stale: false },
};

it.each([
  { method: 'GET', issue: '0', status: 400, code: 'invalid-request' },
  { method: 'GET', issue: '1', status: 404, code: 'not-found' },
  { method: 'GET', issue: '2', status: 503, code: 'unavailable' },
  { method: 'POST', issue: '1', status: 415, code: 'unsupported', payload: 'text' },
  { method: 'POST', issue: '1', status: 400, code: 'invalid-request', payload: { index: -1 } },
  {
    method: 'POST',
    issue: '1',
    status: 409,
    code: 'stale-action',
    payload: { jobId: 'owner', index: 0, runId: 'run-1', revision: 3 },
  },
] as const)(
  'reports reconciliation reset HTTP outcome $status ($method $issue)',
  drivingAdapterUnitTests,
  async (test) => {
    const data = await liveBoard({ scopeId: 'recovery-http', initial });
    const app = factoryServer({
      ...data,
      reconciliationReset: {
        run: Effect.runPromise,
        target: (issue) =>
          issue === 2
            ? Effect.fail(new Unavailable({ operation: 'recovery-target', cause: 'private cause' }))
            : Effect.succeed(undefined),
        reset: () => Effect.succeed('occupied' as const),
      },
    });
    try {
      const response = await app.inject({
        method: test.method,
        url: `/api/v2/reconciliation-resets/${test.issue}`,
        payload: 'payload' in test ? test.payload : undefined,
      });
      expect(response.statusCode).toBe(test.status);
      expect(response.headers['content-type']).toContain('application/problem+json');
      expect(response.json()).toMatchObject({ status: test.status, code: test.code });
      expect(response.body).not.toContain('private cause');
    } finally {
      await app.close();
    }
  }
);

it(
  'returns a fresh read failure when the saved CI policy becomes unavailable',
  drivingAdapterUnitTests,
  async () => {
    const data = await liveBoard({ scopeId: 'ci-policy-http', initial });
    let unavailable = false;
    const app = factoryServer({
      ...data,
      ciPolicy: {
        run: Effect.runPromise,
        ignoredCiChecks: Effect.suspend(() =>
          unavailable
            ? Effect.fail(new Unavailable({ operation: 'ci-policy', cause: 'private cause' }))
            : Effect.succeed(['Advisory mutation'])
        ),
      },
    });
    try {
      const saved = await app.inject('/api/v2/ci-policy');
      expect(saved.statusCode).toBe(200);
      expect(saved.headers['cache-control']).toBe('no-store');
      expect(saved.json()).toEqual({ ignoredCiChecks: ['Advisory mutation'] });

      unavailable = true;
      const failed = await app.inject('/api/v2/ci-policy');
      expect(failed.statusCode).toBe(503);
      expect(failed.headers['cache-control']).toBe('no-store');
      expect(failed.headers['content-type']).toContain('application/problem+json');
      expect(failed.json()).toMatchObject({ status: 503, code: 'unavailable' });
      expect(failed.body).not.toContain('private cause');
    } finally {
      await app.close();
    }
  }
);

it.each(['implementation', 'review', 'publication', 'babysitting', 'ci'] as const)(
  'reports manual worker activity without rewinding $stage or accepting old-head checks: %s',
  drivingAdapterUnitTests,
  async (stage) => {
    const { parkedSnapshot, pullObservation } = await import('./fixtures/v2.js');
    const pull = pullObservation(2, {
      head: 'c'.repeat(40),
      evidenceHead: 'a'.repeat(40),
      ci: 'PENDING',
    });
    const input = { ...parkedSnapshot(pull, true) };
    const source = input.jobs[0];
    if (source.kind !== 'job' || source.execution.kind !== 'found') throw new Error('Missing job');
    input.jobs = [
      {
        ...source,
        resume: undefined,
        execution: { ...source.execution, status: 'running', manual: { runId: 'manual-9' } },
        delivery: {
          stage,
          commit: 'a'.repeat(40),
          ready: false,
          landed: false,
          pr: { kind: 'found', url: pull.url, commit: pull.head, ready: false, landed: false },
        },
      },
    ];
    input.localWork = [];
    const board = await liveBoard({ scopeId: 'manual-worker', initial: input });
    const snapshot = board.snapshot();
    expect(snapshot.entities.items['item:pr:rafaeltab/wallpaperdb/2'].status).toMatchObject({
      code: 'worker-active',
      active: true,
    });
    expect(snapshot.entities.jobs['job:rafaeltab/wallpaperdb/1'].stage).toBe(stage);
    expect(snapshot.entities.pullRequests['pr:rafaeltab/wallpaperdb/2'].readiness).toMatchObject({
      state: 'not-ready',
      reasons: [{ code: 'unverified', message: 'Factory has not verified this comparison.' }],
    });
    input.jobs = [
      {
        ...source,
        resume: undefined,
        execution: { ...source.execution, status: 'completed', manual: { runId: 'manual-9' } },
        delivery: {
          stage,
          commit: 'a'.repeat(40),
          ready: false,
          landed: false,
          pr: { kind: 'found', url: pull.url, commit: pull.head, ready: false, landed: false },
        },
      },
    ];
    await board.publish({ ...input, observations: { ...input.observations, observedAt: 3000 } });
    expect(board.snapshot().entities.items['item:pr:rafaeltab/wallpaperdb/2'].status).toMatchObject(
      {
        code: 'awaiting-verification',
        active: false,
      }
    );
    const current = {
      ...input,
      observations: {
        ...input.observations,
        observedAt: 4000,
        facts: {
          issues: input.observations.facts?.issues ?? [],
          pullRequests: [
            pullObservation(2, {
              ...pull,
              evidenceHead: pull.head,
              checkRuns: pull.checkRuns?.map((check) => ({ ...check, head: pull.head })),
            }),
          ],
        },
      },
    };
    await board.publish(current);
    expect(board.snapshot().entities.items['item:pr:rafaeltab/wallpaperdb/2'].status.code).toBe(
      'ci-running'
    );
    await board.publish({
      ...current,
      observations: {
        ...current.observations,
        observedAt: 5000,
        facts: {
          ...current.observations.facts,
          pullRequests: [{ ...pull, mergeability: 'CONFLICTING' }],
        },
      },
    });
    expect(board.snapshot().entities.items['item:pr:rafaeltab/wallpaperdb/2'].status).toMatchObject(
      {
        code: 'conflict',
        active: false,
      }
    );
    expect(board.snapshot().entities.jobs['job:rafaeltab/wallpaperdb/1'].stage).toBe(stage);
  }
);

it.each([
  { observedAt: 3000, base: 'main', mergeability: undefined, expected: 'awaiting-verification' },
  { observedAt: 3000, base: 'main', mergeability: 'conflicting', expected: 'conflict' },
  { observedAt: 3000, base: 'main', mergeability: 'clean', expected: 'awaiting-verification' },
  { observedAt: 1000, base: 'main', mergeability: 'conflicting', expected: 'ci-running' },
  { observedAt: 3000, base: 'other', mergeability: 'conflicting', expected: 'ci-running' },
] as const)(
  'uses only fresh matching publication heads to fence old CI: $observedAt/$base',
  drivingAdapterUnitTests,
  async ({ observedAt, base, mergeability, expected }) => {
    const { parkedSnapshot, pullObservation } = await import('./fixtures/v2.js');
    const pull = pullObservation(2, { ci: 'PENDING' });
    const input = { ...parkedSnapshot(pull, true), localWork: [] };
    const source = input.jobs[0];
    if (source.kind !== 'job' || source.execution.kind !== 'found') throw new Error('Missing job');
    input.jobs = [
      {
        ...source,
        resume: undefined,
        execution: { ...source.execution, status: 'completed', manual: { runId: 'manual-9' } },
        delivery: {
          stage: 'ci',
          commit: 'c'.repeat(40),
          ready: false,
          landed: false,
          pr: {
            kind: 'found',
            url: pull.url,
            commit: 'c'.repeat(40),
            base,
            mergeability,
            ready: false,
            landed: false,
          },
        },
      },
    ];
    input.observations = { ...input.observations, jobsObservedAt: observedAt };
    const board = await liveBoard({ scopeId: 'manual-stale-metadata', initial: input });
    const status = board.snapshot().entities.items['item:pr:rafaeltab/wallpaperdb/2'].status;
    expect(status.code).toBe(expected);
    if (expected === 'conflict') expect(status.active).toBe(false);
  }
);

it.each(['implementation', 'review', 'publication'] as const)(
  'reports a settled %s worker that still owns background work as in progress',
  drivingAdapterUnitTests,
  async (stage) => {
    const { parkedSnapshot, pullObservation } = await import('./fixtures/v2.js');
    const input = { ...parkedSnapshot(pullObservation(2), false) };
    const source = input.jobs[0];
    if (source.kind !== 'job' || source.execution.kind !== 'found') throw new Error('Missing job');
    input.jobs = [
      {
        ...source,
        resume: undefined,
        execution: {
          ...source.execution,
          status: 'completed',
          backgroundTasks: 1,
          run: { id: 'run-3', ordinal: 3 },
        },
        delivery: { stage, commit: source.intent.base, ready: false, landed: false },
      },
    ];
    input.localWork = [];
    input.coordinationIdle = true;
    const board = await liveBoard({ scopeId: 'background-work', initial: input });
    const snapshot = board.snapshot();
    const expected = {
      implementation: 'implementing',
      review: 'reviewing-code',
      publication: 'publishing',
    };
    expect(snapshot.entities.items['item:issue:rafaeltab/wallpaperdb/1']).toMatchObject({
      status: { code: expected[stage], active: true },
      attention: { state: 'none' },
    });
    expect(snapshot.entities.jobs['job:rafaeltab/wallpaperdb/1'].execution).toMatchObject({
      state: 'known',
      value: { state: 'running' },
    });
    expect(snapshot.meta.activity?.uncertainty).toEqual([]);
    expect(snapshot.meta.activity?.items.map((item) => item.issue)).toEqual([1]);
  }
);

it(
  'keeps a settled worker without background work unverified',
  drivingAdapterUnitTests,
  async () => {
    const { parkedSnapshot, pullObservation } = await import('./fixtures/v2.js');
    const input = { ...parkedSnapshot(pullObservation(2), false) };
    const source = input.jobs[0];
    if (source.kind !== 'job' || source.execution.kind !== 'found') throw new Error('Missing job');
    input.jobs = [
      {
        ...source,
        resume: undefined,
        execution: { ...source.execution, status: 'completed', backgroundTasks: 0 },
        delivery: {
          stage: 'implementation',
          commit: source.intent.base,
          ready: false,
          landed: false,
        },
      },
    ];
    input.localWork = [];
    const board = await liveBoard({ scopeId: 'no-background-work', initial: input });
    expect(
      board.snapshot().entities.items['item:issue:rafaeltab/wallpaperdb/1'].status
    ).toMatchObject({ code: 'completion-unverified', active: false });
  }
);

it(
  'reports a worker waiting for a maintainer answer as a known waiting execution',
  drivingAdapterUnitTests,
  async () => {
    const { parkedSnapshot, pullObservation } = await import('./fixtures/v2.js');
    const input = { ...parkedSnapshot(pullObservation(2), false) };
    const source = input.jobs[0];
    if (source.kind !== 'job' || source.execution.kind !== 'found') throw new Error('Missing job');
    input.jobs = [{ ...source, execution: { ...source.execution, status: 'waiting-for-input' } }];
    const board = await liveBoard({ scopeId: 'waiting-for-input', initial: input });
    expect(board.snapshot().entities.jobs['job:rafaeltab/wallpaperdb/1'].execution).toMatchObject({
      state: 'known',
      value: { state: 'waiting' },
    });
  }
);

it.each(
  (['implementation', 'review', 'publication', 'babysitting', 'ci'] as const).flatMap((stage) =>
    ['completed', 'idle', 'failed', 'interrupted', 'cancelled', 'rolled_back'].map((status) => ({
      stage,
      status,
    }))
  )
)(
  'reports a terminal $stage worker with $status without implying accepted completion or active execution',
  drivingAdapterUnitTests,
  async ({ stage, status }) => {
    const { parkedSnapshot, pullObservation } = await import('./fixtures/v2.js');
    const input = { ...parkedSnapshot(pullObservation(2), true) };
    const source = input.jobs[0];
    if (source.kind !== 'job' || source.execution.kind !== 'found') throw new Error('Missing job');
    input.jobs = [
      {
        ...source,
        resume: undefined,
        execution: { ...source.execution, status },
        delivery: {
          stage,
          commit: source.intent.base,
          ready: false,
          landed: false,
          active: true,
          pr: {
            kind: 'found',
            url: pullObservation(2).url,
            commit: pullObservation(2).head,
            ready: false,
            landed: false,
          },
        },
      },
    ];
    input.localWork = [];
    const board = await liveBoard({ scopeId: 'terminal-reporting', initial: input });
    const item = board.snapshot().entities.items['item:pr:rafaeltab/wallpaperdb/2'];
    expect(item.status.code).toBe('completion-unverified');
    expect(item.status.active).toBe(false);
    expect(
      board.snapshot().entities.pullRequests['pr:rafaeltab/wallpaperdb/2'].readiness.state
    ).not.toBe('ready');
  }
);

it.each([
  {
    reported: 'conflicting' as const,
    raw: 'UNKNOWN' as const,
    head: 'a'.repeat(40),
    base: 'main',
    observedAt: 3000,
    expected: 'conflict',
  },
  {
    reported: 'conflicting' as const,
    raw: 'UNKNOWN' as const,
    head: 'c'.repeat(40),
    base: 'main',
    observedAt: 3000,
    expected: 'conflict',
  },
  {
    reported: 'conflicting' as const,
    raw: 'UNKNOWN' as const,
    head: 'a'.repeat(40),
    base: 'other',
    observedAt: 3000,
    expected: 'completion-unverified',
  },
  {
    reported: 'conflicting' as const,
    raw: 'UNKNOWN' as const,
    head: 'a'.repeat(40),
    base: 'main',
    observedAt: 1000,
    expected: 'completion-unverified',
  },
  {
    reported: 'clean' as const,
    raw: 'CONFLICTING' as const,
    head: 'a'.repeat(40),
    base: 'main',
    observedAt: 3000,
    expected: 'completion-unverified',
  },
  {
    reported: 'pending' as const,
    raw: 'CONFLICTING' as const,
    head: 'a'.repeat(40),
    base: 'main',
    observedAt: 3000,
    expected: 'completion-unverified',
  },
  {
    reported: undefined,
    raw: 'CONFLICTING' as const,
    head: 'a'.repeat(40),
    base: 'main',
    observedAt: 3000,
    expected: 'conflict',
  },
])(
  'reports matching current publication conflicts over terminal fallback: $expected $head $base $observedAt',
  drivingAdapterUnitTests,
  async ({ reported, raw, head, base, observedAt, expected }) => {
    const { parkedSnapshot, pullObservation } = await import('./fixtures/v2.js');
    const pull = pullObservation(2, { mergeability: raw });
    const input = { ...parkedSnapshot(pull, true) };
    const source = input.jobs[0];
    if (source.kind !== 'job' || source.execution.kind !== 'found') throw new Error('Missing job');
    input.jobs = [
      {
        ...source,
        resume: undefined,
        execution: { ...source.execution, status: 'completed' },
        delivery: {
          stage: 'ci',
          commit: pull.head,
          ready: false,
          landed: false,
          active: true,
          pr: {
            kind: 'found',
            url: pull.url,
            commit: head,
            base,
            ready: false,
            landed: false,
            mergeability: reported,
          },
        },
      },
    ];
    input.localWork = [];
    input.observations = { ...input.observations, jobsObservedAt: observedAt };
    const board = await liveBoard({ scopeId: 'publication-conflict', initial: input });
    expect(board.snapshot().entities.items['item:pr:rafaeltab/wallpaperdb/2'].status.code).toBe(
      expected
    );
    expect(board.snapshot().entities.items['item:pr:rafaeltab/wallpaperdb/2'].status.active).toBe(
      false
    );
    expect(
      board.snapshot().entities.pullRequests['pr:rafaeltab/wallpaperdb/2'].metadata
    ).toMatchObject({
      observedAt: new Date(2000).toISOString(),
      value: { mergeability: raw === 'CONFLICTING' ? 'conflicting' : 'pending' },
    });
  }
);

it.each([
  {
    active: false,
    landed: true,
    mismatch: false,
    question: false,
    recovery: false,
    visible: false,
  },
  {
    active: false,
    landed: false,
    mismatch: false,
    question: false,
    recovery: false,
    visible: true,
  },
  { active: false, landed: true, mismatch: true, question: false, recovery: false, visible: true },
  { active: true, landed: true, mismatch: false, question: false, recovery: false, visible: true },
  { active: false, landed: true, mismatch: false, question: true, recovery: false, visible: false },
  { active: false, landed: true, mismatch: false, question: false, recovery: true, visible: false },
  {
    active: false,
    landed: true,
    mismatch: false,
    question: false,
    recovery: false,
    maintenanceActive: true,
    visible: true,
  },
  {
    active: false,
    landed: true,
    mismatch: false,
    question: false,
    recovery: false,
    maintenanceActive: false,
    visible: false,
  },
])(
  'retires only inactive verified landed items despite retained OPEN metadata: %j',
  drivingAdapterUnitTests,
  async ({ active, landed, mismatch, question, recovery, maintenanceActive, visible }) => {
    const { parkedSnapshot, pullObservation } = await import('./fixtures/v2.js');
    const pull = pullObservation(2);
    const input = { ...parkedSnapshot(pull, true) };
    const source = input.jobs[0];
    if (source.kind !== 'job' || source.execution.kind !== 'found') throw new Error('Missing job');
    input.jobs = [
      {
        ...source,
        resume: undefined,
        execution: { ...source.execution, status: 'completed' },
        delivery: {
          stage: 'ci',
          commit: pull.head,
          ready: false,
          landed,
          active,
          ...(recovery ? { activity: 'manual-recovery' as const } : {}),
          ...(question ? { question: { id: 'q', text: 'Resolve remaining work' } } : {}),
          pr: {
            kind: 'found',
            url: pull.url,
            commit: mismatch ? 'c'.repeat(40) : pull.head,
            base: 'main',
            ready: false,
            landed,
          },
        },
      },
    ];
    input.localWork = [];
    if (maintenanceActive !== undefined) {
      input.recoveries = [
        {
          issue: source.intent.issue,
          pr: pull.url,
          progress: 'Independent maintenance',
          active: maintenanceActive,
          phase: maintenanceActive ? 'resolving' : 'manual-recovery',
        },
      ];
    }
    if (active) {
      input.state = {
        ...input.state,
        admissions: [
          ...input.state.admissions,
          { issue: 3, base: source.intent.base, context: '' },
        ],
      };
      input.jobs = [
        ...input.jobs,
        {
          ...source,
          intent: { ...source.intent, id: 'active-owner', issue: 3 },
          resume: undefined,
          execution: { ...source.execution, status: 'running' },
          delivery: {
            stage: 'publication',
            commit: pull.head,
            ready: false,
            landed: false,
            active: true,
            pr: {
              kind: 'found',
              url: pull.url,
              commit: pull.head,
              base: 'main',
              ready: false,
              landed: false,
            },
          },
        },
      ];
    }
    const before: ScheduleSnapshot = {
      ...input,
      jobs: input.jobs.map((job) =>
        job.kind === 'job' && job.delivery
          ? {
              ...job,
              delivery: {
                ...job.delivery,
                landed: false,
                pr:
                  job.delivery.pr?.kind === 'found'
                    ? { ...job.delivery.pr, landed: false }
                    : job.delivery.pr,
              },
            }
          : job
      ),
    };
    const board = await liveBoard({ scopeId: 'retire-landed', initial: before });
    expect(board.snapshot().entities.items['item:pr:rafaeltab/wallpaperdb/2']).toBeDefined();
    await board.publish(input);
    expect(!!board.snapshot().entities.items['item:pr:rafaeltab/wallpaperdb/2']).toBe(visible);
    expect(Object.keys(board.snapshot().entities.jobs)).toHaveLength(active ? 2 : 1);
    if (landed)
      expect(board.snapshot().meta.factory.concurrency.occupied).toBe(
        active || maintenanceActive ? 1 : 0
      );
    expect(
      board.snapshot().entities.pullRequests['pr:rafaeltab/wallpaperdb/2'].metadata
    ).toMatchObject({ value: { state: 'open' } });
  }
);

it.each(['question', 'manual-recovery', 'cancelled', 'running'] as const)(
  'keeps %s reporting ahead of a known conflict',
  drivingAdapterUnitTests,
  async (guard) => {
    const { parkedSnapshot, pullObservation } = await import('./fixtures/v2.js');
    const pull = pullObservation(2, { mergeability: 'CONFLICTING', ci: 'PENDING' });
    const input = { ...parkedSnapshot(pull, true) };
    const job = input.jobs[0];
    if (job.kind !== 'job' || job.execution.kind !== 'found') throw new Error('Missing job');
    input.jobs = [
      {
        ...job,
        resume: undefined,
        execution: { ...job.execution, status: guard === 'running' ? 'running' : 'completed' },
        delivery: {
          stage: 'publication',
          commit: pull.head,
          ready: false,
          landed: false,
          active: true,
          ...(guard === 'manual-recovery' ? { activity: 'manual-recovery' as const } : {}),
          pr: {
            kind: 'found',
            url: pull.url,
            commit: pull.head,
            base: 'main',
            ready: false,
            landed: false,
          },
        },
      },
    ];
    if (guard !== 'question')
      input.localWork =
        guard === 'cancelled'
          ? [{ intent: job.intent, control: { revision: 1, cancelled: true, claimed: [] } }]
          : [];
    const board = await liveBoard({ scopeId: 'conflict-obligations', initial: input });
    const expected = {
      question: 'awaiting-answer',
      'manual-recovery': 'manual-recovery',
      cancelled: 'cancelled',
      running: 'publishing',
    };
    expect(board.snapshot().entities.items['item:pr:rafaeltab/wallpaperdb/2'].status.code).toBe(
      expected[guard]
    );
    if (guard === 'running')
      expect(board.snapshot().entities.items['item:pr:rafaeltab/wallpaperdb/2'].status.active).toBe(
        true
      );
  }
);

it.each([
  { conflict: true, sibling: 'running' as const, active: true },
  { conflict: true, sibling: 'waiting' as const, active: true },
  { conflict: true, sibling: 'completed' as const, active: false },
  { conflict: false, sibling: 'running' as const, active: true },
])(
  'reports mixed-worker activity with conflict=$conflict and sibling=$sibling',
  drivingAdapterUnitTests,
  async ({ conflict, sibling, active }) => {
    const { parkedSnapshot, pullObservation } = await import('./fixtures/v2.js');
    const pull = pullObservation(2, { mergeability: 'UNKNOWN', ci: 'PENDING' });
    const input = { ...parkedSnapshot(pull, true) };
    const source = input.jobs[0];
    if (source.kind !== 'job' || source.execution.kind !== 'found') throw new Error('Missing job');
    const publication = {
      kind: 'found' as const,
      url: pull.url,
      commit: pull.head,
      base: 'main',
      ready: false,
      landed: false,
    };
    input.jobs = [
      {
        ...source,
        resume: undefined,
        execution: { ...source.execution, status: 'completed' },
        delivery: {
          stage: 'ci',
          commit: pull.head,
          ready: false,
          landed: false,
          active: true,
          pr: { ...publication, mergeability: conflict ? 'conflicting' : 'pending' },
        },
      },
      {
        ...source,
        intent: { ...source.intent, id: 'sibling', issue: 3 },
        resume: undefined,
        execution: { ...source.execution, status: sibling },
        delivery: {
          stage: 'publication',
          commit: pull.head,
          ready: false,
          landed: false,
          active: true,
          pr: publication,
        },
      },
    ];
    input.state = {
      ...input.state,
      admissions: [...input.state.admissions, { issue: 3, base: source.intent.base, context: '' }],
    };
    input.localWork = [];
    input.observations = { ...input.observations, jobsObservedAt: 3000 };
    const board = await liveBoard({ scopeId: 'conflict-sibling', initial: input });
    const snapshot = board.snapshot();
    expect(snapshot.entities.items['item:pr:rafaeltab/wallpaperdb/2'].status).toMatchObject({
      code: conflict ? 'conflict' : 'ci-running',
      active,
    });
    expect(snapshot.entities.jobs['job:rafaeltab/wallpaperdb/3'].occupiesCapacity).toBe(true);
  }
);

it(
  'shows accepted ready CI without requiring historical parent metadata',
  drivingAdapterUnitTests,
  async () => {
    const { parkedSnapshot, pullObservation } = await import('./fixtures/v2.js');
    const pull = pullObservation(2, { ci: 'SUCCESS', review: 'REVIEW_REQUIRED' });
    const input = { ...parkedSnapshot(pull, true) };
    const source = input.jobs[0];
    if (source.kind !== 'job' || source.execution.kind !== 'found') throw new Error('Missing job');
    input.jobs = [
      {
        ...source,
        prerequisite: { url: pull.url, commit: pull.head, base: 'main' },
        execution: { ...source.execution, status: 'completed' },
        delivery: {
          stage: 'ci',
          commit: pull.head,
          ready: true,
          landed: false,
          active: false,
          pr: { kind: 'found', url: pull.url, commit: pull.head, ready: true, landed: false },
        },
      },
    ];
    input.localWork = [];
    const board = await liveBoard({ scopeId: 'ready-reporting', initial: input });
    expect(board.snapshot().entities.items['item:pr:rafaeltab/wallpaperdb/2'].status.code).toBe(
      'ready'
    );
  }
);

it(
  'retains the readiness verification time until the PR comparison changes',
  capabilityTests,
  async () => {
    const { parkedSnapshot, pullObservation } = await import('./fixtures/v2.js');
    function readySnapshot(head: string, jobsObservedAt: number): ScheduleSnapshot {
      const pull = pullObservation(2, { head, evidenceHead: head, ci: 'SUCCESS' });
      const input = parkedSnapshot(pull, true);
      const source = input.jobs[0];
      if (source.kind !== 'job' || source.execution.kind !== 'found')
        throw new Error('Missing job');
      return {
        ...input,
        localWork: [],
        observations: { ...input.observations, jobsObservedAt },
        jobs: [
          {
            ...source,
            resume: undefined,
            execution: { ...source.execution, status: 'completed' },
            delivery: {
              stage: 'ci',
              commit: head,
              ready: true,
              landed: false,
              active: false,
              pr: { kind: 'found', url: pull.url, commit: head, ready: true, landed: false },
            },
          },
        ],
      };
    }
    const firstHead = 'a'.repeat(40);
    const board = await boardCapability({
      scopeId: 'readiness-reconfirmation',
      initial: readySnapshot(firstHead, 2000),
    });
    const id = 'pr:rafaeltab/wallpaperdb/2';
    const before = board.snapshot();
    expect(before.entities.pullRequests[id].readiness).toMatchObject({
      state: 'ready',
      verifiedAt: new Date(2000).toISOString(),
      comparison: { headOid: firstHead, baseRef: 'main' },
    });

    await Effect.runPromise(board.publish(readySnapshot(firstHead, 3000)));
    const reconfirmed = board.snapshot();
    expect(reconfirmed.entities.sources['source:factory'].observedAt).toBe(
      new Date(3000).toISOString()
    );
    expect(reconfirmed.entities.pullRequests[id]).toEqual(before.entities.pullRequests[id]);
    const changes = board.changes(before.cursor);
    if (!('kind' in changes) || changes.kind !== 'changes') throw new Error('Missing changes');
    expect(changes.batches.flatMap((batch) => batch.changes)).not.toContainEqual(
      expect.objectContaining({ table: 'pullRequests' })
    );

    const nextHead = 'c'.repeat(40);
    await Effect.runPromise(board.publish(readySnapshot(nextHead, 4000)));
    expect(board.snapshot().entities.pullRequests[id].readiness).toMatchObject({
      state: 'ready',
      verifiedAt: new Date(4000).toISOString(),
      comparison: { headOid: nextHead, baseRef: 'main' },
    });
  }
);

it(
  'keeps a repair on its durably owned PR when provider associations are unavailable',
  drivingAdapterUnitTests,
  async () => {
    const { parkedSnapshot, pullObservation } = await import('./fixtures/v2.js');
    const pull = pullObservation(2, {
      linkedIssues: [1],
      ci: 'FAILURE',
      review: 'REVIEW_REQUIRED',
    });
    const input = { ...parkedSnapshot(pull, false) };
    const source = input.jobs[0];
    if (source.kind !== 'job' || source.execution.kind !== 'found') throw new Error('Missing job');
    const owner = { threadId: source.execution.threadId, prUrl: pull.url };
    input.localWork = [
      {
        intent: source.intent,
        control: { revision: 1, cancelled: false, claimed: [], ownership: owner },
      },
    ];
    input.threads = {
      state: 'current',
      stale: false,
      facts: { environmentId: 'installed', projectId: 'project', threads: [] },
    };
    input.jobs = [
      {
        ...source,
        execution: { kind: 'ambiguous' },
        delivery: {
          stage: 'babysitting',
          commit: pull.head,
          ready: false,
          landed: false,
          active: true,
          activity: 'repairing',
        },
      },
    ];
    const board = await liveBoard({ scopeId: 'repair-binding', initial: input });
    const snapshot = board.snapshot();
    expect(snapshot.entities.jobs['job:rafaeltab/wallpaperdb/1'].pullRequestId).toBe(
      'pr:rafaeltab/wallpaperdb/2'
    );
    expect(snapshot.entities.jobs['job:rafaeltab/wallpaperdb/1'].threadId).toBe(
      'thread:installed/t1'
    );
    expect(snapshot.entities.items['item:issue:rafaeltab/wallpaperdb/1']).toBeUndefined();
    expect(snapshot.entities.items['item:pr:rafaeltab/wallpaperdb/2'].jobIds).toEqual([
      'job:rafaeltab/wallpaperdb/1',
    ]);
  }
);

it(
  'prioritizes failed CI over a provider review request on an unmanaged PR',
  drivingAdapterUnitTests,
  async () => {
    const { pullObservation } = await import('./fixtures/v2.js');
    const board = await liveBoard({
      scopeId: 'failed-ci',
      initial: {
        ...initial,
        observations: {
          state: 'current',
          stale: false,
          observedAt: 2000,
          facts: {
            issues: [],
            pullRequests: [pullObservation(2, { ci: 'FAILURE', review: 'REVIEW_REQUIRED' })],
          },
        },
      },
    });
    expect(board.snapshot().entities.items['item:pr:rafaeltab/wallpaperdb/2'].status.code).toBe(
      'ci-failed'
    );
  }
);

it.each(['running', 'completed'])(
  'reports an observation failure honestly after a cached %s execution',
  drivingAdapterUnitTests,
  async (status) => {
    const { parkedSnapshot, pullObservation } = await import('./fixtures/v2.js');
    const source = parkedSnapshot(pullObservation(2), true);
    const worker = source.jobs[0];
    if (worker.kind !== 'job' || worker.execution.kind !== 'found')
      throw new Error('Missing worker');
    const board = await liveBoard({
      scopeId: 'observation-failure',
      initial: {
        ...source,
        localWork: [],
        jobs: [
          {
            ...worker,
            execution: { ...worker.execution, status },
            delivery: {
              ...worker.delivery,
              stage: 'implementation',
              commit: worker.intent.base,
              ready: false,
              landed: false,
              question: undefined,
            },
          },
        ],
        observations: {
          ...source.observations,
          items: {
            [`job:${worker.intent.id}`]: {
              generation: 1,
              sequence: 2,
              attemptedAt: 30,
              observedAt: 20,
              failedAt: 30,
              error: 'inspect-stage',
            },
          },
        },
      },
    });
    expect(board.snapshot().entities.items['item:pr:rafaeltab/wallpaperdb/2'].status).toMatchObject(
      {
        code: status === 'completed' ? 'completion-unverified' : 'unknown',
        active: false,
      }
    );
  }
);

it.each(['controlled', 'sqlite'] as const)(
  'releases a Retry rejected before execution without losing replay or uncertain protection in %s',
  drivingAdapterIntegrationTests,
  async (backend) => {
    const { mkdtemp, rm } = await import('node:fs/promises');
    const { tmpdir } = await import('node:os');
    const { sqliteBoard } = await import('../src/adapters/store/index.js');
    const { stoppedImplementationSnapshot } = await import('./fixtures/v2.js');
    const directory = await mkdtemp(`${tmpdir()}/factory-retry-release-`);
    const input = { ...stoppedImplementationSnapshot() };
    const store =
      backend === 'sqlite' ? sqliteBoard(directory, 'retry-release') : controlledBoardStore();
    let effects = 0;
    const create = async () => {
      const board = await liveBoard({
        scopeId: 'retry-release',
        initial: input,
        store,
        autoExecute: false,
        commands: {
          execute: () =>
            Effect.sync(() => {
              effects++;
              return { state: 'uncertain', result: null, reasons: [] };
            }),
        },
      });
      return {
        board,
        app: factoryServer(board),
      };
    };
    const first = await create();
    try {
      const action = (await first.app.inject('/api/v2/board')).json<FactoryV2Snapshot>().entities
        .actions['action:retry/job:rafaeltab/wallpaperdb/1'];
      if (action.availability.state !== 'available') throw new Error('Missing Retry');
      const request = {
        commandId: '00000000-0000-4000-8000-000000000091',
        kind: 'retry',
        actionId: action.id,
        precondition: action.availability.precondition,
        payload: {},
      };
      expect(
        (await first.app.inject({ method: 'POST', url: '/api/v2/commands', payload: request }))
          .statusCode
      ).toBe(202);
      await first.board.publish({
        ...input,
        recoveries: [
          {
            issue: 2,
            pr: 'https://github.com/rafaeltab/wallpaperdb/pull/2',
            active: true,
            phase: 'resolving',
            progress: 'Controlled prerequisite repair',
          },
        ],
      });
      const busy = (await first.app.inject('/api/v2/board')).json<FactoryV2Snapshot>();
      expect(busy.meta.factory.concurrency.occupied).toBe(1);
      expect(busy.entities.actions[action.id].availability.state).toBe('disabled');
      await first.board.execute();
      const rejected = (await first.app.inject(`/api/v2/commands/${request.commandId}`)).json();
      expect(rejected).toMatchObject({ state: 'rejected', reasons: [{ code: 'stale-action' }] });
      expect(effects).toBe(0);
      await first.board.publish(input);
      const restored = (await first.app.inject('/api/v2/board')).json<FactoryV2Snapshot>().entities
        .actions[action.id];
      expect(restored.availability).toMatchObject({
        state: 'available',
        precondition: request.precondition,
      });
      const retry = { ...request, commandId: '00000000-0000-4000-8000-000000000092' };
      expect(
        (await first.app.inject({ method: 'POST', url: '/api/v2/commands', payload: retry }))
          .statusCode
      ).toBe(202);
      await first.board.execute();
      const uncertain = (await first.app.inject(`/api/v2/commands/${retry.commandId}`)).json();
      expect(uncertain.state).toBe('uncertain');
      expect(effects).toBe(1);
      expect(
        (
          await first.app.inject({ method: 'POST', url: '/api/v2/commands', payload: request })
        ).json()
      ).toEqual(rejected);
      await first.app.close();
      const reopened = await create();
      try {
        expect(
          (
            await reopened.app.inject({ method: 'POST', url: '/api/v2/commands', payload: request })
          ).json()
        ).toEqual(rejected);
        expect(
          (
            await reopened.app.inject({ method: 'POST', url: '/api/v2/commands', payload: retry })
          ).json()
        ).toEqual(uncertain);
        expect(
          (
            await reopened.app.inject({
              method: 'POST',
              url: '/api/v2/commands',
              payload: { ...request, commandId: '00000000-0000-4000-8000-000000000093' },
            })
          ).statusCode
        ).toBe(412);
        expect(effects).toBe(1);
      } finally {
        await reopened.app.close();
      }
    } finally {
      await first.app.close();
      await rm(directory, { recursive: true, force: true });
    }
  }
);

it.each(['controlled', 'sqlite'] as const)(
  'retains claimed Retry opportunities after rejected or succeeded execution in %s',
  drivingAdapterIntegrationTests,
  async (backend) => {
    const { mkdtemp, rm } = await import('node:fs/promises');
    const { tmpdir } = await import('node:os');
    const { sqliteBoard } = await import('../src/adapters/store/index.js');
    const { stoppedImplementationSnapshot } = await import('./fixtures/v2.js');
    for (const state of ['rejected', 'succeeded'] as const) {
      const directory = await mkdtemp(`${tmpdir()}/factory-retry-claimed-`);
      const input = { ...stoppedImplementationSnapshot() };
      let effects = 0;
      const result: CommandRecord['receipt']['result'] =
        state === 'succeeded' ? { jobId: 'job:rafaeltab/wallpaperdb/1' } : null;
      const store =
        backend === 'sqlite' ? sqliteBoard(directory, 'retry-claimed') : controlledBoardStore();
      const board = await liveBoard({
        scopeId: 'retry-claimed',
        initial: input,
        autoExecute: false,
        store,
        commands: {
          execute: () =>
            Effect.sync(() => {
              effects++;
              return {
                state,
                result,
                reasons:
                  state === 'rejected'
                    ? [{ code: 'stale-action', message: 'Controlled post-claim rejection' }]
                    : [],
              };
            }),
        },
      });
      const app = factoryServer(board);
      try {
        const action = (await app.inject('/api/v2/board')).json<FactoryV2Snapshot>().entities
          .actions['action:retry/job:rafaeltab/wallpaperdb/1'];
        if (action.availability.state !== 'available') throw new Error('Missing Retry');
        const request = {
          commandId: '00000000-0000-4000-8000-000000000094',
          kind: 'retry',
          actionId: action.id,
          precondition: action.availability.precondition,
          payload: {},
        };
        expect(
          (await app.inject({ method: 'POST', url: '/api/v2/commands', payload: request }))
            .statusCode
        ).toBe(202);
        await board.execute();
        const receipt = (await app.inject(`/api/v2/commands/${request.commandId}`)).json();
        expect(receipt.state).toBe(state);
        expect(
          (await app.inject({ method: 'POST', url: '/api/v2/commands', payload: request })).json()
        ).toEqual(receipt);
        expect(
          (
            await app.inject({
              method: 'POST',
              url: '/api/v2/commands',
              payload: { ...request, commandId: '00000000-0000-4000-8000-000000000095' },
            })
          ).statusCode
        ).toBe(412);
        expect(effects).toBe(1);
        await app.close();
        const reopened = await liveBoard({
          scopeId: 'retry-claimed',
          initial: input,
          autoExecute: false,
          store,
        });
        const restoredApp = factoryServer(reopened);
        try {
          expect(
            (
              await restoredApp.inject({
                method: 'POST',
                url: '/api/v2/commands',
                payload: request,
              })
            ).json()
          ).toEqual(receipt);
          expect(
            (
              await restoredApp.inject({
                method: 'POST',
                url: '/api/v2/commands',
                payload: { ...request, commandId: '00000000-0000-4000-8000-000000000096' },
              })
            ).statusCode
          ).toBe(412);
          expect(effects).toBe(1);
        } finally {
          await restoredApp.close();
        }
      } finally {
        await app.close();
        await rm(directory, { recursive: true, force: true });
      }
    }
  }
);

it(
  'upgrades legacy Retry receipts without discarding evidence or releasing uncertain opportunities',
  drivingAdapterIntegrationTests,
  async () => {
    const { mkdtemp, mkdir, readFile, writeFile, copyFile, rm } = await import('node:fs/promises');
    const { tmpdir } = await import('node:os');
    const { join, resolve } = await import('node:path');
    const { default: Database } = await import('better-sqlite3');
    const { drizzle } = await import('drizzle-orm/better-sqlite3');
    const { migrate } = await import('drizzle-orm/better-sqlite3/migrator');
    const { initializeState } = await import('../src/platform/index.js');
    const { sqliteBoard } = await import('../src/adapters/store/index.js');
    const { stoppedImplementationSnapshot } = await import('./fixtures/v2.js');
    const directory = await mkdtemp(`${tmpdir()}/factory-retry-upgrade-`);
    try {
      const stateDirectory = join(directory, 'state');
      const legacyMigrations = join(directory, 'legacy-migrations');
      await mkdir(stateDirectory);
      await mkdir(join(legacyMigrations, 'meta'), { recursive: true });
      const journal: { entries: { idx: number; tag: string }[] } = JSON.parse(
        await readFile(resolve('drizzle/meta/_journal.json'), 'utf8')
      );
      const entries = journal.entries.filter((entry) => entry.idx <= 13);
      for (const entry of entries)
        await copyFile(
          resolve(`drizzle/${entry.tag}.sql`),
          join(legacyMigrations, `${entry.tag}.sql`)
        );
      await writeFile(
        join(legacyMigrations, 'meta/_journal.json'),
        JSON.stringify({ ...journal, entries })
      );
      const input = { ...stoppedImplementationSnapshot() };
      const cases = [
        {
          state: 'rejected',
          reasons: [
            { code: 'stale-action', message: 'The accepted action changed before execution.' },
          ],
          releases: true,
        },
        {
          state: 'rejected',
          reasons: [{ code: 'command-rejected', message: 'Retained rejection' }],
          releases: false,
        },
        { state: 'rejected', reasons: [], releases: false },
        { state: 'uncertain', reasons: [], releases: false },
        // An accepted command never reached its worker claim, so a restart rejects and frees it.
        { state: 'accepted', reasons: [], releases: true },
        { state: 'running', reasons: [], releases: false },
        { state: 'succeeded', reasons: [], releases: false },
      ];
      const records = [];
      const client = new Database(join(stateDirectory, 'factory.sqlite'));
      try {
        migrate(drizzle(client), { migrationsFolder: legacyMigrations });
        expect(client.prepare('PRAGMA table_info(v2_commands)').all()).not.toEqual(
          expect.arrayContaining([expect.objectContaining({ name: 'execution_claimed' })])
        );
        for (const [index, scenario] of cases.entries()) {
          const scope = `retry-legacy-${index}`;
          const preview = await liveBoard({ scopeId: scope, initial: input, autoExecute: false });
          const app = factoryServer(preview);
          try {
            const action = (await app.inject('/api/v2/board')).json<FactoryV2Snapshot>().entities
              .actions['action:retry/job:rafaeltab/wallpaperdb/1'];
            if (action.availability.state !== 'available') throw new Error('Missing Retry');
            const request = {
              commandId: `00000000-0000-4000-8000-${String(200 + index * 2).padStart(12, '0')}`,
              actionId: action.id,
              precondition: action.availability.precondition,
              kind: 'retry',
              payload: {},
            };
            const receipt = {
              commandId: request.commandId,
              version:
                scenario.state === 'accepted' ? '1' : scenario.state === 'running' ? '2' : '3',
              actionId: action.id,
              state: scenario.state,
              acceptedAt: new Date(1000).toISOString(),
              completedAt:
                scenario.state === 'accepted' ||
                scenario.state === 'running' ||
                scenario.state === 'uncertain'
                  ? null
                  : new Date(2000).toISOString(),
              reasons: scenario.reasons,
              result:
                scenario.state === 'succeeded' ? { jobId: 'job:rafaeltab/wallpaperdb/1' } : null,
              resultingCursor: null,
            };
            const stopped = input.jobs[0];
            if (stopped.kind !== 'job' || !stopped.retry) throw new Error('Missing failed attempt');
            const target = {
              retry: { jobId: stopped.intent.id, ...stopped.retry },
              scheduleRevision: input.state.revision,
            };
            client
              .prepare(
                'INSERT INTO v2_commands(id, scope, request, receipt, retry_target) VALUES (?, ?, ?, ?, ?)'
              )
              .run(
                request.commandId,
                scope,
                JSON.stringify(request),
                JSON.stringify(receipt),
                JSON.stringify(target)
              );
            records.push({
              scope,
              request,
              receipt,
              scenario,
              nextId: `00000000-0000-4000-8000-${String(201 + index * 2).padStart(12, '0')}`,
            });
          } finally {
            await app.close();
          }
        }
      } finally {
        client.close();
      }
      initializeState(stateDirectory);
      for (const record of records) {
        const board = await liveBoard({
          scopeId: record.scope,
          initial: input,
          autoExecute: false,
          store: sqliteBoard(stateDirectory, record.scope),
        });
        const app = factoryServer(board);
        try {
          const action = (await app.inject('/api/v2/board')).json<FactoryV2Snapshot>().entities
            .actions[record.request.actionId];
          expect(action.availability).toMatchObject({
            state: 'available',
            precondition: record.request.precondition,
          });
          const before = (await app.inject(`/api/v2/commands/${record.request.commandId}`)).json();
          if (record.scenario.state === 'accepted')
            expect(before).toMatchObject({
              state: 'rejected',
              reasons: [{ code: 'interrupted-before-start' }],
            });
          else if (record.scenario.state === 'running') expect(before.state).toBe('uncertain');
          else expect(before).toEqual(record.receipt);
          const response = await app.inject({
            method: 'POST',
            url: '/api/v2/commands',
            payload: { ...record.request, commandId: record.nextId },
          });
          expect(response.statusCode).toBe(record.scenario.releases ? 202 : 412);
          expect(
            (
              await app.inject({ method: 'POST', url: '/api/v2/commands', payload: record.request })
            ).json()
          ).toEqual(before);
          expect((await app.inject(`/api/v2/commands/${record.request.commandId}`)).json()).toEqual(
            before
          );
        } finally {
          await app.close();
        }
      }
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }
);

it.each(['controlled', 'sqlite'] as const)(
  'atomically accepts one Retry opportunity across independent %s HTTP producers and retains replay on reopen',
  drivingAdapterIntegrationTests,
  async (backend) => {
    const { mkdtemp, rm } = await import('node:fs/promises');
    const { tmpdir } = await import('node:os');
    const { sqliteBoard } = await import('../src/adapters/store/index.js');
    const { stoppedImplementationSnapshot } = await import('./fixtures/v2.js');
    const directory = await mkdtemp(`${tmpdir()}/factory-retry-claim-`);
    const input = { ...stoppedImplementationSnapshot() };
    const shared =
      backend === 'sqlite' ? sqliteBoard(directory, 'retry-claim') : controlledBoardStore();
    const create = async () => {
      const board = await liveBoard({
        scopeId: 'retry-claim',
        initial: input,
        store: shared,
        autoExecute: false,
      });
      return {
        board,
        app: factoryServer(board),
      };
    };
    const first = await create(),
      second = await create();
    try {
      const snapshot = (await first.app.inject('/api/v2/board')).json<FactoryV2Snapshot>();
      const action = snapshot.entities.actions['action:retry/job:rafaeltab/wallpaperdb/1'];
      if (action.availability.state !== 'available') throw new Error('Missing Retry action');
      const make = (id: string) => ({
        commandId: id,
        actionId: action.id,
        precondition:
          action.availability.state === 'available' ? action.availability.precondition : '',
        kind: 'retry',
        payload: {},
      });
      const commands = [
        make('00000000-0000-4000-8000-000000000081'),
        make('00000000-0000-4000-8000-000000000082'),
      ];
      const responses = await Promise.all([
        first.app.inject({ method: 'POST', url: '/api/v2/commands', payload: commands[0] }),
        second.app.inject({ method: 'POST', url: '/api/v2/commands', payload: commands[1] }),
      ]);
      expect(responses.map((r) => r.statusCode).sort()).toEqual([202, 412]);
      const winner = responses.findIndex((r) => r.statusCode === 202);
      expect(responses[1 - winner].json()).toMatchObject({ code: 'stale-action' });
      await first.app.close();
      await second.app.close();
      const restored = await create();
      try {
        const prior = (
          await restored.app.inject(`/api/v2/commands/${commands[winner].commandId}`)
        ).json();
        // The winner was accepted but never claimed by a worker, so nothing ran.
        expect(prior).toMatchObject({
          state: 'rejected',
          reasons: [{ code: 'interrupted-before-start' }],
        });
        const replay = await restored.app.inject({
          method: 'POST',
          url: '/api/v2/commands',
          payload: commands[winner],
        });
        expect(replay.statusCode).toBe(200);
        expect(replay.json()).toEqual(prior);
        expect(
          (
            await restored.app.inject({
              method: 'POST',
              url: '/api/v2/commands',
              payload: make('00000000-0000-4000-8000-000000000083'),
            })
          ).statusCode
        ).toBe(202);
      } finally {
        await restored.app.close();
      }
    } finally {
      await first.app.close();
      await second.app.close();
      await rm(directory, { recursive: true, force: true });
    }
  }
);

it.each(['failed-publication', 'competing-publication'] as const)(
  'binds Retry to the displayed failed attempt through %s',
  drivingAdapterIntegrationTests,
  async (scenario) => {
    const { mkdtemp, rm } = await import('node:fs/promises');
    const { tmpdir } = await import('node:os');
    const { sqliteBoard } = await import('../src/adapters/store/index.js');
    const { stoppedImplementationSnapshot } = await import('./fixtures/v2.js');
    const directory = await mkdtemp(`${tmpdir()}/factory-retry-publication-`);
    const original = stoppedImplementationSnapshot(),
      next = stoppedImplementationSnapshot(1);
    const durable = sqliteBoard(directory, 'retry-publication');
    const other = await liveBoard({
      scopeId: 'retry-publication',
      initial: original,
      store: durable,
      autoExecute: false,
    });
    let fault = false;
    const store: BoardStore = {
      ...durable,
      save: (record, cursor) => {
        if (!fault) return durable.save(record, cursor);
        if (scenario === 'failed-publication')
          return Effect.fail(
            new Unavailable({ operation: 'controlled-retry-publication', cause: null })
          );
        return Effect.tryPromise({
          try: () =>
            other.publish({
              ...original,
              observations: { ...original.observations, startedAt: 2000 },
            }),
          catch: (cause) => new Unavailable({ operation: 'controlled-competing-retry', cause }),
        }).pipe(Effect.andThen(durable.save(record, cursor)));
      },
    };
    const received: CommandRecord['retryTarget'][] = [];
    const board = await liveBoard({
      scopeId: 'retry-publication',
      initial: original,
      store,
      autoExecute: false,
      commands: {
        execute: (_command, _action, _input, targets) =>
          Effect.sync(() => {
            received.push(targets?.retryTarget);
            return targets?.retryTarget?.retry.threadId === 'stopped-1'
              ? { state: 'succeeded' as const, result: null, reasons: [] }
              : {
                  state: 'rejected' as const,
                  result: null,
                  reasons: [{ code: 'stale-retry', message: 'The displayed attempt changed.' }],
                };
          }),
      },
    });
    const app = factoryServer(board);
    try {
      fault = true;
      if (scenario === 'failed-publication') await expect(board.publish(next)).rejects.toThrow();
      else await board.publish(next);
      fault = false;
      const displayed = (await app.inject('/api/v2/board')).json<FactoryV2Snapshot>();
      const action = displayed.entities.actions['action:retry/job:rafaeltab/wallpaperdb/1'];
      if (action.availability.state !== 'available') throw new Error('Retry unavailable');
      const request = {
        commandId: '00000000-0000-4000-8000-000000000084',
        kind: 'retry',
        payload: {},
        actionId: action.id,
        precondition: action.availability.precondition,
      };
      expect(
        (await app.inject({ method: 'POST', url: '/api/v2/commands', payload: request })).statusCode
      ).toBe(202);
      await board.execute();
      expect(received).toHaveLength(1);
      expect(received[0]?.retry).toMatchObject({
        threadId: 'stopped-0',
        runId: 'failed-0',
        attempt: 0,
        index: 0,
      });
      const receipt = (await app.inject(`/api/v2/commands/${request.commandId}`)).json();
      expect(receipt.state).toBe('rejected');
      await board.publish(next);
      expect(
        (await app.inject({ method: 'POST', url: '/api/v2/commands', payload: request })).json()
      ).toEqual(receipt);
      expect(received).toHaveLength(1);
    } finally {
      await app.close();
      other.close();
      await rm(directory, { recursive: true, force: true });
    }
  }
);
it.each(['unknown-environment', 'missing-metadata', 'known-metadata'] as const)(
  'preserves the exact planning thread association with %s',
  drivingAdapterUnitTests,
  async (scenario) => {
    const environment = scenario !== 'unknown-environment';
    const board = await liveBoard({
      scopeId: 'planning-context',
      initial: {
        ...initial,
        threads: {
          state: 'current',
          stale: false,
          observedAt: 2,
          facts: environment
            ? {
                environmentId: 'exact-env',
                projectId: 'project',
                threads:
                  scenario === 'known-metadata'
                    ? [
                        {
                          threadId: 'planner-thread',
                          title: 'Known planner',
                          createdAt: null,
                          updatedAt: null,
                          status: 'interrupted',
                          branch: null,
                          worktree: null,
                          pullRequests: [],
                        },
                      ]
                    : [],
              }
            : undefined,
        },
        planningSafety: {
          maximumAttempts: 3,
          consecutiveModelDeadlineFailures: 1,
          pendingNoticeCount: 1,
          notice: {
            id: 'notice',
            version: 1,
            createdAt: 840000,
            acknowledgedAt: null,
            failures: [
              {
                attemptId: 'owned-model',
                code: 'model-deadline',
                message: 'Model deadline exceeded',
                attemptStartedAt: 0,
                modelHandedOffAt: 180000,
                deadline: 780000,
                failedAt: 840000,
                attemptElapsedMs: 840000,
                modelElapsedMs: 660000,
                threadId: 'planner-thread',
                runId: 'owned-run',
              },
            ],
          },
        },
      },
    });
    const app = factoryServer(board);
    try {
      const snapshot = (await app.inject('/api/v2/board')).json<FactoryV2Snapshot>();
      const failure = requireFixture(
        snapshot.meta.factory.planning.notice,
        'snapshot.meta.factory.planning.notice'
      ).failures[0];
      expect(failure.threadId).toBe(environment ? 'thread:exact-env/planner-thread' : null);
      expect(failure.runId).toBe('owned-run');
      if (failure.threadId)
        expect(snapshot.entities.threads[failure.threadId].metadata.state).toBe(
          scenario === 'known-metadata' ? 'known' : 'unknown'
        );
    } finally {
      await app.close();
    }
  }
);
it.each(['after-acceptance', 'failed-publication', 'competing-publication'] as const)(
  'binds acknowledgement to the displayed notice through %s',
  drivingAdapterIntegrationTests,
  async (scenario) => {
    const { mkdtemp, rm } = await import('node:fs/promises');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const { sqliteBoard } = await import('../src/adapters/store/index.js');
    const directory = await mkdtemp(join(tmpdir(), 'factory-ack-publication-'));
    const durable = sqliteBoard(directory, 'acknowledgement');
    const failure = {
      attemptId: 'owned-attempt',
      code: 'model-deadline' as const,
      message: 'Model deadline exceeded',
      attemptStartedAt: 0,
      modelHandedOffAt: 180000,
      deadline: 780000,
      failedAt: 840000,
      attemptElapsedMs: 840000,
      modelElapsedMs: 660000,
      threadId: null,
      runId: null,
    };
    const notice = {
      id: 'notice-one',
      version: 1,
      createdAt: 840000,
      acknowledgedAt: null,
      failures: [failure],
    };
    const input: ScheduleSnapshot = {
      ...initial,
      planningSafety: {
        maximumAttempts: 3,
        consecutiveModelDeadlineFailures: 1,
        pendingNoticeCount: 1,
        notice,
      },
    };
    let authoritative = notice;
    let publicationFault = false;
    let competing: Awaited<ReturnType<typeof liveBoard>> | undefined;
    const store: BoardStore = {
      ...durable,
      save: (record, cursor) =>
        Effect.suspend(() => {
          if (!publicationFault) return durable.save(record, cursor);
          if (scenario === 'failed-publication')
            return Effect.fail(
              new Unavailable({ operation: 'controlled-publication-failure', cause: null })
            );
          const other = competing;
          if (!other) return Effect.die('Missing competing publisher');
          return Effect.tryPromise({
            try: () =>
              other.publish({ ...input, observations: { ...input.observations, startedAt: 2000 } }),
            catch: (cause) =>
              new Unavailable({ operation: 'controlled-competing-publication', cause }),
          }).pipe(Effect.andThen(durable.save(record, cursor)));
        }),
    };
    const applied: CommandRecord['planningNotice'][] = [];
    const board = await liveBoard({
      scopeId: 'acknowledgement',
      initial: input,
      autoExecute: false,
      store,
      commands: {
        execute: (_command, _action, _input, expected) =>
          Effect.sync(() => {
            applied.push(expected?.planningNotice);
            return expected?.planningNotice?.id === authoritative.id &&
              expected.planningNotice.version === authoritative.version
              ? { state: 'succeeded' as const, result: null, reasons: [] }
              : {
                  state: 'rejected' as const,
                  result: null,
                  reasons: [{ code: 'stale-action', message: 'Notice changed' }],
                };
          }),
      },
    });
    const app = factoryServer(board);
    try {
      if (scenario === 'competing-publication')
        competing = await liveBoard({
          scopeId: 'acknowledgement',
          initial: input,
          store: durable,
          autoExecute: false,
        });
      const snapshot = (await app.inject('/api/v2/board')).json<FactoryV2Snapshot>();
      const action = Object.values(snapshot.entities.actions).find(
        (a) => a.kind === 'acknowledge-planning-failures'
      );
      if (action?.availability.state !== 'available') throw new Error('Missing notice action');
      const request = {
        commandId: '00000000-0000-4000-8000-000000000091',
        actionId: action.id,
        precondition: action.availability.precondition,
        kind: 'acknowledge-planning-failures',
        payload: {},
      };
      if (scenario === 'after-acceptance')
        expect(
          (await app.inject({ method: 'POST', url: '/api/v2/commands', payload: request }))
            .statusCode
        ).toBe(202);
      authoritative = {
        ...notice,
        version: 2,
        failures: [failure, { ...failure, attemptId: 'second-attempt' }],
      };
      const nextInput: ScheduleSnapshot = {
        ...input,
        planningSafety: {
          ...requireFixture(input.planningSafety, 'input.planningSafety'),
          notice: authoritative,
          consecutiveModelDeadlineFailures: 2,
        },
      };
      if (scenario !== 'after-acceptance') {
        publicationFault = true;
        if (scenario === 'failed-publication')
          await expect(board.publish(nextInput)).rejects.toThrow();
        else await board.publish(nextInput);
        publicationFault = false;
        expect(
          (await app.inject('/api/v2/board')).json().meta.factory.planning.notice.failures
        ).toHaveLength(1);
        expect(
          (await app.inject({ method: 'POST', url: '/api/v2/commands', payload: request }))
            .statusCode
        ).toBe(202);
      }
      await board.execute();
      expect(applied).toEqual([{ id: 'notice-one', version: 1 }]);
      expect((await app.inject(`/api/v2/commands/${request.commandId}`)).json()).toMatchObject({
        state: 'rejected',
        reasons: [{ code: 'stale-action' }],
      });
      const originalReceipt = (await app.inject(`/api/v2/commands/${request.commandId}`)).json();
      await board.publish(nextInput);
      expect(
        (
          await app.inject({
            method: 'POST',
            url: '/api/v2/commands',
            payload: { ...request, commandId: '00000000-0000-4000-8000-000000000092' },
          })
        ).statusCode
      ).toBe(412);
      expect(
        (await app.inject({ method: 'POST', url: '/api/v2/commands', payload: request })).statusCode
      ).toBe(200);
      expect(applied).toHaveLength(1);
      const updated = (await app.inject('/api/v2/board')).json<FactoryV2Snapshot>();
      const fresh = Object.values(updated.entities.actions).find(
        (a) => a.kind === 'acknowledge-planning-failures'
      );
      if (fresh?.availability.state !== 'available')
        throw new Error('Missing refreshed notice action');
      const freshRequest = {
        ...request,
        commandId: '00000000-0000-4000-8000-000000000093',
        actionId: fresh.id,
        precondition: fresh.availability.precondition,
      };
      expect(
        (await app.inject({ method: 'POST', url: '/api/v2/commands', payload: freshRequest }))
          .statusCode
      ).toBe(202);
      await board.execute();
      expect((await app.inject(`/api/v2/commands/${freshRequest.commandId}`)).json().state).toBe(
        'succeeded'
      );
      expect(applied).toEqual([
        { id: 'notice-one', version: 1 },
        { id: 'notice-one', version: 2 },
      ]);
      expect(
        (await app.inject({ method: 'POST', url: '/api/v2/commands', payload: request })).json()
      ).toEqual(originalReceipt);
      expect(applied).toHaveLength(2);
    } finally {
      await app.close();
      await competing?.close();
      await rm(directory, { recursive: true, force: true });
    }
  }
);
it(
  'rebuilds a cached notice without its private target before accepting acknowledgement',
  drivingAdapterIntegrationTests,
  async () => {
    const { mkdtemp, rm } = await import('node:fs/promises');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const { sqliteBoard } = await import('../src/adapters/store/index.js');
    const directory = await mkdtemp(join(tmpdir(), 'factory-ack-cache-'));
    const store = sqliteBoard(directory, 'ack-cache');
    const input: ScheduleSnapshot = {
      ...initial,
      planningSafety: {
        maximumAttempts: 3,
        consecutiveModelDeadlineFailures: 1,
        pendingNoticeCount: 1,
        notice: {
          id: 'legacy-notice',
          version: 1,
          createdAt: 660000,
          acknowledgedAt: null,
          failures: [
            {
              attemptId: 'owned-model',
              code: 'model-deadline',
              message: 'Model deadline exceeded',
              attemptStartedAt: 0,
              modelHandedOffAt: 0,
              deadline: 600000,
              failedAt: 660000,
              attemptElapsedMs: 660000,
              modelElapsedMs: 660000,
              threadId: null,
              runId: null,
            },
          ],
        },
      },
    };
    const old = await liveBoard({
      scopeId: 'ack-cache',
      initial: input,
      now: () => 900000,
      store: {
        ...store,
        save: (record, cursor) =>
          store.save(
            {
              snapshot: record.snapshot,
              details: record.details,
              history: record.history,
              inputVersion: record.inputVersion,
            },
            cursor
          ),
      },
    });
    old.close();
    const received: CommandRecord['planningNotice'][] = [];
    const board = await liveBoard({
      scopeId: 'ack-cache',
      initial: input,
      now: () => 900000,
      store,
      autoExecute: false,
      commands: {
        execute: (_command, _action, _input, target) =>
          Effect.sync(() => {
            received.push(target?.planningNotice);
            return target?.planningNotice?.id === 'legacy-notice' &&
              target.planningNotice.version === 1
              ? { state: 'succeeded' as const, result: null, reasons: [] }
              : {
                  state: 'rejected' as const,
                  result: null,
                  reasons: [{ code: 'stale-action', message: 'Missing published target' }],
                };
          }),
      },
    });
    const app = factoryServer(board);
    try {
      const snapshot = (await app.inject('/api/v2/board')).json<FactoryV2Snapshot>();
      const action = Object.values(snapshot.entities.actions).find(
        (a) => a.kind === 'acknowledge-planning-failures'
      );
      if (action?.availability.state !== 'available')
        throw new Error('Missing retained notice action');
      const commandId = '00000000-0000-4000-8000-000000000094';
      expect(
        (
          await app.inject({
            method: 'POST',
            url: '/api/v2/commands',
            payload: {
              commandId,
              actionId: action.id,
              precondition: action.availability.precondition,
              kind: 'acknowledge-planning-failures',
              payload: {},
            },
          })
        ).statusCode
      ).toBe(202);
      await board.execute();
      expect((await app.inject(`/api/v2/commands/${commandId}`)).json().state).toBe('succeeded');
      expect(received).toEqual([{ id: 'legacy-notice', version: 1 }]);
    } finally {
      await app.close();
      await rm(directory, { recursive: true, force: true });
    }
  }
);
it.each([
  { error: () => new Error('private-cause'), status: 500, type: 'generic-server' },
  {
    error: () => new Unavailable({ operation: 'private-operation', cause: 'private-cause' }),
    status: 503,
    type: 'factory-unavailable',
  },
])(
  'translates live read failure to $status $type without diagnostic disclosure',
  drivingAdapterUnitTests,
  async (scenario) => {
    const board = await liveBoard({ scopeId: 'test', initial });
    let broken = false;
    const app = factoryServer({
      ...board,
      snapshot: (headers) => {
        if (broken) throw scenario.error();
        return board.snapshot(headers);
      },
    });
    try {
      expect((await app.inject('/api/v2/board')).statusCode).toBe(200);
      broken = true;
      const response = await app.inject('/api/v2/board');
      expect(response.statusCode).toBe(scenario.status);
      expect(response.json()).toMatchObject({
        status: scenario.status,
        code: 'unavailable',
        type: `https://github.com/rafaeltab/wallpaperdb/blob/main/docs/problems/${scenario.type}.md`,
      });
      expect(response.body).not.toContain('private');
    } finally {
      await app.close();
    }
  }
);
it(
  'serves a stable live board with explicit unavailable provider evidence without provider calls on reads',
  drivingAdapterUnitTests,
  async () => {
    const board = await liveBoard({ scopeId: 'test', initial, now: () => 1000 });
    const app = factoryServer(board);
    try {
      const first = await app.inject('/api/v2/board');
      expect(first.statusCode).toBe(200);
      const snapshot = first.json<FactoryV2Snapshot>();
      expect(snapshot.meta).toMatchObject({
        dataMode: 'live',
        coverage: { state: 'unavailable' },
        factory: {
          paused: true,
          admission: { consumed: 0 },
          execution: { model: 'gpt-6.1-sol', effort: null, mode: null, permissionLevel: null },
          ignoredCiChecks: [],
          planning: {
            maximumAttempts: 3,
            consecutiveModelDeadlineFailures: 0,
            pendingNoticeCount: 0,
            notice: null,
          },
        },
      });
      expect(snapshot.entities.sources['source:github']).toMatchObject({
        observedAt: null,
        refresh: 'unavailable',
      });
      expect((await app.inject('/api/v2/board')).body).toBe(first.body);
      expect(
        (
          await app.inject({
            url: '/api/v2/board',
            headers: { 'if-none-match': first.headers.etag },
          })
        ).statusCode
      ).toBe(304);
      expect(
        (
          await app.inject(`/api/v2/board/changes?after=${encodeURIComponent(snapshot.cursor)}`)
        ).json()
      ).toEqual({ kind: 'unchanged', cursor: snapshot.cursor });
      expect((await app.inject('/health')).json()).toEqual({ status: 'ok' });
    } finally {
      await app.close();
    }
  }
);

it.each([false, true])(
  'reports an in-flight metadata refresh with historical failure=%s',
  drivingAdapterUnitTests,
  async (historical) => {
    const board = await liveBoard({
      scopeId: 'refresh-state',
      now: () => 300100,
      initial: {
        ...initial,
        observations: {
          state: 'loading',
          stale: historical,
          startedAt: 300000,
          ...(historical
            ? { observedAt: 1000, failedAt: 2000, error: 'historical-private-error' }
            : {}),
        },
      },
    });
    const app = factoryServer(board);
    try {
      const snapshot = (await app.inject('/api/v2/board')).json<FactoryV2Snapshot>();
      expect(snapshot.entities.sources['source:github']).toMatchObject({
        refresh: 'refreshing',
        observedAt: historical ? new Date(1000).toISOString() : null,
        lastAttemptAt: new Date(300000).toISOString(),
        nextAttemptAt: null,
      });
      expect(snapshot.entities.sources['source:github'].failure?.code ?? null).toBe(
        historical ? 'provider-unavailable' : null
      );
      expect(JSON.stringify(snapshot)).not.toContain('historical-private-error');
    } finally {
      await app.close();
    }
  }
);

it(
  'publishes real issue and PR facts atomically with stable card identities and explicit head-only evidence',
  drivingAdapterUnitTests,
  async () => {
    const board = await liveBoard({ scopeId: 'test', initial, now: () => 1000 });
    const app = factoryServer(board);
    try {
      const before = (await app.inject('/api/v2/board')).json<FactoryV2Snapshot>();
      await board.publish({
        ...initial,
        observations: {
          state: 'current',
          stale: false,
          observedAt: 2000,
          facts: {
            issues: [
              {
                number: 1,
                url: 'https://github.com/rafaeltab/wallpaperdb/issues/1',
                title: 'Implement board',
                open: true,
                candidate: true,
                labels: ['ready-for-agent'],
                assignees: [],
                projectStatus: 'Planned',
                projectPriority: 'P0',
                projectSize: 'S',
                commentCount: 0,
                blockers: [2],
                parents: [9],
                pullRequests: [],
                updatedAt: '2026-11-06T12:00:00Z',
                labelDetails: [{ id: 'L1', name: 'ready-for-agent', color: 'abcdef' }],
                assigneeDetails: [],
                projectDetails: {
                  projectId: 'P1',
                  status: { id: 'S1', name: 'Planned', rank: null },
                  priority: { id: 'O1', name: 'P0', rank: 0 },
                  size: { id: 'O2', name: 'S', rank: 1 },
                },
                nativeBlockers: [2],
                nativeParent: 9,
              },
            ],
            pullRequests: [
              {
                number: 42,
                url: 'https://github.com/rafaeltab/wallpaperdb/pull/42',
                state: 'OPEN',
                head: 'a'.repeat(40),
                headBranch: 'feature',
                base: 'b'.repeat(40),
                baseBranch: 'main',
                linkedIssues: [1],
                crossReferencedIssues: [],
                review: 'REVIEW_REQUIRED',
                ci: 'SUCCESS',
                evidenceHead: 'a'.repeat(40),
                title: 'Board API',
                draft: false,
                updatedAt: '2026-11-06T12:00:00Z',
                mergeability: 'MERGEABLE',
                labelDetails: [],
                checkRuns: [
                  {
                    id: 'C1',
                    name: 'typecheck',
                    state: 'passed',
                    url: null,
                    head: 'a'.repeat(40),
                    startedAt: null,
                    completedAt: null,
                  },
                ],
                reviewers: [],
              },
            ],
          },
        },
      });
      const after = (await app.inject('/api/v2/board')).json<FactoryV2Snapshot>();
      expect(after.entities.issues['issue:rafaeltab/wallpaperdb/1'].metadata).toMatchObject({
        state: 'known',
        value: { title: 'Implement board', labelIds: ['label:L1'] },
      });
      expect(after.entities.issues['issue:rafaeltab/wallpaperdb/2'].metadata.state).toBe('unknown');
      const pr = after.entities.pullRequests['pr:rafaeltab/wallpaperdb/42'];
      expect(pr.metadata).toMatchObject({
        state: 'known',
        value: { title: 'Board API', draft: false },
      });
      expect(pr.checks).toMatchObject({
        state: 'known',
        value: {
          comparison: { headOid: 'a'.repeat(40), baseOid: null },
          groups: [{ name: 'typecheck', requirement: 'unknown' }],
        },
      });
      expect(pr.readiness.state).toBe('not-ready');
      const cards = Object.values(after.entities.items);
      expect(cards).toHaveLength(1);
      expect(cards[0]).toMatchObject({
        section: 'in-review',
        attention: { state: 'required' },
        subject: { kind: 'pull-request', metadataIssueId: 'issue:rafaeltab/wallpaperdb/1' },
      });
      const delta = (
        await app.inject(`/api/v2/board/changes?after=${encodeURIComponent(before.cursor)}`)
      ).json();
      expect(delta).toMatchObject({
        kind: 'changes',
        batches: [{ fromCursor: before.cursor, toCursor: after.cursor }],
      });
      expect(after.meta.coverage.state).toBe('partial');
    } finally {
      await app.close();
    }
  }
);

it(
  'retains the projection across restart and durably deduplicates commands before checking stale preconditions',
  drivingAdapterIntegrationTests,
  async () => {
    const { mkdtemp, rm } = await import('node:fs/promises');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const { sqliteBoard } = await import('../src/adapters/store/index.js');
    const directory = await mkdtemp(join(tmpdir(), 'factory-v2-'));
    let configured = 0;
    const store = sqliteBoard(directory);
    const commands = {
      execute: () =>
        Effect.sync(() => {
          configured++;
          return { state: 'succeeded' as const, result: null, reasons: [] };
        }),
    };
    const create = async () => {
      const board = await liveBoard({
        scopeId: 'test',
        initial,
        store,
        commands,
        now: () => 1000,
        run: Effect.runPromise,
      });
      return {
        board,
        app: factoryServer(board),
      };
    };
    try {
      const first = await create();
      const snapshot = (await first.app.inject('/api/v2/board')).json<FactoryV2Snapshot>();
      const configure = Object.values(snapshot.entities.actions).find(
        (a) => a.kind === 'configure'
      );
      if (configure?.availability.state !== 'available') throw new Error('Configure unavailable');
      const command = {
        commandId: '00000000-0000-4000-8000-000000000001',
        actionId: configure.id,
        precondition: configure.availability.precondition,
        kind: 'configure',
        payload: {
          paused: false,
          concurrency: { kind: 'limited', maximum: 1 },
          admissionAllowance: { kind: 'limited', maximum: 3 },
        },
      };
      const accepted = await first.app.inject({
        method: 'POST',
        url: '/api/v2/commands',
        payload: command,
      });
      expect(accepted.statusCode).toBe(202);
      await first.board.idle();
      expect(
        (await first.app.inject(`/api/v2/commands/${command.commandId}`)).json()
      ).toMatchObject({
        state: 'succeeded',
      });
      await first.app.close();
      const second = await create();
      try {
        expect((await second.app.inject('/api/v2/board')).json().cursor).toBe(snapshot.cursor);
        expect(
          (await second.app.inject({ method: 'POST', url: '/api/v2/commands', payload: command }))
            .statusCode
        ).toBe(200);
        expect(configured).toBe(1);
        expect(
          (
            await second.app.inject({
              method: 'POST',
              url: '/api/v2/commands',
              payload: { ...command, payload: { ...command.payload, paused: true } },
            })
          ).json()
        ).toMatchObject({ code: 'id-reused' });
        expect(
          (
            await second.app.inject({
              method: 'POST',
              url: '/api/v2/commands',
              payload: {
                ...command,
                commandId: '00000000-0000-4000-8000-000000000002',
                precondition: 'old',
              },
            })
          ).json()
        ).toMatchObject({ code: 'stale-action' });
      } finally {
        await second.app.close();
      }
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }
);

function controlledBoardStore(): BoardStore {
  let saved: BoardRecord | undefined;
  const records = new Map<string, CommandRecord>();
  const executionClaims = new Set<string>();
  return {
    read: () => Effect.succeed(saved),
    save: (record: BoardRecord, expectedCursor: string | null) =>
      Effect.sync(() => {
        if ((saved?.snapshot.cursor ?? null) !== expectedCursor) return false;
        saved = record;
        return true;
      }),
    command: (id: string) => Effect.succeed(records.get(id)),
    accept: (record: CommandRecord) =>
      Effect.sync(() => {
        if (records.has(record.request.commandId)) return false;
        if (
          record.request.kind === 'retry' &&
          [...records.values()].some(
            (existing) =>
              existing.request.kind === 'retry' &&
              existing.request.actionId === record.request.actionId &&
              existing.request.precondition === record.request.precondition &&
              (executionClaims.has(existing.request.commandId) ||
                existing.receipt.state !== 'rejected' ||
                !['stale-action', 'interrupted-before-start'].includes(
                  existing.receipt.reasons[0]?.code ?? ''
                ))
          )
        )
          return false;
        records.set(record.request.commandId, record);
        return true;
      }),
    claim: (record: CommandRecord) =>
      Effect.sync(() => {
        const prior = records.get(record.request.commandId);
        if (prior?.receipt.state !== 'accepted') return false;
        executionClaims.add(record.request.commandId);
        records.set(record.request.commandId, record);
        return true;
      }),
    finish: (record: CommandRecord) =>
      Effect.sync(() => {
        records.set(record.request.commandId, record);
      }),
    interruptPending: (reasons, at) =>
      Effect.sync(() => {
        for (const [id, record] of records)
          if (record.receipt.state === 'accepted' || record.receipt.state === 'running')
            records.set(id, {
              ...record,
              receipt: {
                ...record.receipt,
                version: `${record.receipt.version}-restart`,
                ...(record.receipt.state === 'accepted'
                  ? { state: 'rejected', completedAt: at, reasons: [reasons.unstarted] }
                  : { state: 'uncertain', reasons: [reasons.started] }),
              },
            });
      }),
    planBasis: (id) =>
      Effect.succeed(
        [...records.values()].find(
          (r) => r.receipt.result && 'planId' in r.receipt.result && r.receipt.result.planId === id
        )?.basis ?? undefined
      ),
  };
}

type BoardFixture = {
  scopeId: string;
  initial: ScheduleSnapshot;
  now?: () => number;
  store?: BoardStore;
  commands?: BoardCommands;
  run?: typeof Effect.runPromise;
  autoExecute?: boolean;
  attempts?: AttemptStore;
  planner?: IPlanner;
  initialPlan?: import('../src/capabilities/board/index.js').BoardPlan;
};

async function boardCapability(config: BoardFixture) {
  const store = config.store ?? controlledBoardStore();
  const build = makeBoard({ ...config, epoch: 'test' }).pipe(
    Effect.provideService(BoardStore, store),
    Effect.provideService(
      BoardCommands,
      config.commands ?? {
        execute: () => Effect.succeed({ state: 'rejected', result: null, reasons: [] }),
      }
    ),
    Effect.provideService(Time, { now: () => Effect.succeed(config.now?.() ?? 1000) })
  );
  const withAttempts = config.attempts
    ? build.pipe(Effect.provideService(AttemptStore, config.attempts))
    : build;
  return Effect.runPromise(
    config.planner
      ? withAttempts.pipe(Effect.provideService(IPlanner, config.planner))
      : withAttempts
  );
}

async function liveBoard(config: BoardFixture) {
  const board = await boardCapability(config);
  let pending: Promise<void> | undefined;
  const data = liveV2Data(board, Effect.runPromise, () => {
    if (config.autoExecute === false) return;
    pending ??= Effect.runPromise(board.processPending()).finally(() => {
      pending = undefined;
    });
  });
  return {
    ...data,
    publish: (
      input: ScheduleSnapshot,
      plan?: import('../src/capabilities/board/index.js').BoardPlan
    ) => Effect.runPromise(board.publish(input, plan)),
    idle: () => pending ?? Promise.resolve(),
    execute: () => Effect.runPromise(board.processPending()),
  };
}

it('keeps project evidence independent of rich issue metadata', capabilityTests, async () => {
  const { issueObservation } = await import('./fixtures/v2.js');
  const assignee = {
    id: 'U1',
    login: 'contributor',
    name: null,
    avatarUrl: null,
    url: 'https://github.com/contributor',
  };
  const board = await boardCapability({
    scopeId: 'issue-metadata-authority',
    initial: {
      ...initial,
      observations: {
        state: 'current',
        stale: false,
        observedAt: 2000,
        facts: {
          issues: [
            issueObservation(1, {
              assignees: [assignee.login],
              assigneeDetails: [assignee],
            }),
            issueObservation(2, {
              candidate: false,
              assignees: [assignee.login],
              assigneeDetails: undefined,
              labels: ['unconfirmed'],
              labelDetails: [{ id: 'L2', name: 'unconfirmed', color: 'abcdef' }],
              projectStatus: 'Backlog',
              projectDetails: {
                projectId: 'P1',
                status: { id: 'S2', name: 'Backlog', rank: null },
                priority: null,
                size: null,
              },
            }),
          ],
          pullRequests: [],
        },
      },
    },
  });

  const { issues, users, labels } = board.snapshot().entities;
  expect(issues['issue:rafaeltab/wallpaperdb/1'].metadata).toMatchObject({
    state: 'known',
    value: { assigneeIds: ['user:U1'], labelIds: ['label:L1'] },
  });
  expect(users['user:U1']).toMatchObject({ login: 'contributor' });
  expect(labels['label:L1']).toMatchObject({ name: 'ready-for-agent' });
  expect(issues['issue:rafaeltab/wallpaperdb/2']).toMatchObject({
    metadata: { state: 'unknown', reason: 'Rich GitHub metadata has not been observed.' },
    project: {
      state: 'known',
      value: { projectId: 'P1', status: { id: 'S2', name: 'Backlog', rank: null } },
    },
  });
  expect(labels['label:L2']).toBeUndefined();
});

it('keeps coverage partial until issue data is observed again', capabilityTests, async () => {
  const { issueObservation, pullObservation } = await import('./fixtures/v2.js');
  const facts = {
    issues: [issueObservation(1)],
    pullRequests: [pullObservation(2, { linkedIssues: [1] })],
  };
  const input: ScheduleSnapshot = {
    ...initial,
    permissions: {
      automationBlocked: false,
      checks: [
        { permission: 'project-read', state: 'granted' },
        { permission: 'issues-read', state: 'granted' },
        { permission: 'pull-requests-read', state: 'granted' },
      ],
    },
    observations: { state: 'current', stale: false, observedAt: 2000, facts },
  };
  const board = await boardCapability({
    scopeId: 'retained-issue-coverage',
    initial: {
      ...input,
      observations: { ...input.observations, facts: { ...facts, unobserved: 'issues' } },
    },
  });

  expect(board.snapshot().meta.coverage).toEqual({
    state: 'partial',
    reasons: [{ code: 'issues-unavailable', message: 'Issue data is unavailable.' }],
    unresolvedIssueIds: [],
  });

  await Effect.runPromise(
    board.publish({ ...input, observations: { ...input.observations, observedAt: 3000 } })
  );
  expect(board.snapshot().meta.coverage).toEqual({
    state: 'complete',
    reasons: [],
    unresolvedIssueIds: [],
  });
});

it(
  'binds issue search continuations to the normalized query and current index',
  capabilityTests,
  async () => {
    const { issueObservation } = await import('./fixtures/v2.js');
    const input = {
      ...initial,
      observations: {
        state: 'current' as const,
        stale: false,
        observedAt: 2000,
        facts: { issues: [issueObservation(2), issueObservation(1)], pullRequests: [] },
      },
    };
    const board = await boardCapability({ scopeId: 'issue-search-continuation', initial: input });
    const first = board.search(' #ISSUE ', 1);
    expect(first).toMatchObject({ hits: [{ issue: { number: 1 } }] });
    if ('_tag' in first) throw new Error('Expected the first search page');
    const token = requireFixture(first.nextPageToken, 'issue search continuation');

    expect(board.search('issue', 1, token)).toMatchObject({
      query: 'issue',
      nextPageToken: null,
      hits: [{ issue: { number: 2 } }],
    });
    expect(board.search('different', 1, token)).toMatchObject({ reason: 'invalid-input' });

    await Effect.runPromise(
      board.publish({
        ...input,
        observations: {
          ...input.observations,
          observedAt: 3000,
          facts: { issues: [issueObservation(1)], pullRequests: [] },
        },
      })
    );
    expect(board.search('different', 1, token)).toMatchObject({ reason: 'search-expired' });
  }
);

it(
  'expires the oldest issue search continuation when a new one exceeds capacity',
  capabilityTests,
  async () => {
    const { issueObservation } = await import('./fixtures/v2.js');
    const title = 'abcdefghijklmnopqrstuvwxyz0123456789';
    const board = await boardCapability({
      scopeId: 'issue-search-capacity',
      initial: {
        ...initial,
        observations: {
          state: 'current',
          stale: false,
          observedAt: 2000,
          facts: {
            issues: [issueObservation(1, { title }), issueObservation(2, { title })],
            pullRequests: [],
          },
        },
      },
    });
    const continuation = (query: string) => {
      const page = board.search(query, 1);
      if ('_tag' in page) throw new Error(`Expected a search page for ${query}`);
      return requireFixture(page.nextPageToken, `continuation for ${query}`);
    };

    // Distinct substrings fill the cache without growing the issue index.
    const queries: string[] = [];
    for (let start = 0; start < title.length; start++) {
      for (let end = start + 2; end <= title.length; end++) queries.push(title.slice(start, end));
    }
    const [oldestQuery, newerQuery] = queries;
    const oldest = continuation(oldestQuery);
    const newer = continuation(newerQuery);
    for (const query of queries.slice(2, 512)) continuation(query);
    expect(board.search(oldestQuery, 1, oldest)).toMatchObject({
      hits: [{ issue: { number: 2 } }],
      nextPageToken: null,
    });

    continuation(queries[512]);
    expect(board.search(oldestQuery, 1, oldest)).toMatchObject({ reason: 'search-expired' });
    expect(board.search(newerQuery, 1, newer)).toMatchObject({
      hits: [{ issue: { number: 2 } }],
      nextPageToken: null,
    });
  }
);

it(
  'searches the local issue index with generation-bound pages and publishes advisory plan details',
  drivingAdapterUnitTests,
  async () => {
    const { issueObservation } = await import('./fixtures/v2.js');
    const input = {
      ...initial,
      observations: {
        state: 'current' as const,
        stale: false,
        observedAt: 2000,
        facts: {
          issues: [issueObservation(1), issueObservation(2, { candidate: false })],
          pullRequests: [],
        },
      },
    };
    const board = await liveBoard({ scopeId: 'test', initial: input });
    const app = factoryServer(board);
    try {
      const page = (await app.inject('/api/v2/issues/search?q=Issue&limit=1')).json();
      expect(page.hits).toHaveLength(1);
      expect(page.nextPageToken).toBeTypeOf('string');
      const next = (
        await app.inject(
          `/api/v2/issues/search?q=Issue&limit=1&pageToken=${encodeURIComponent(page.nextPageToken)}`
        )
      ).json();
      expect(next.hits[0]).toMatchObject({
        issue: { number: 2 },
        startAction: { availability: { state: 'disabled' } },
      });
      await board.publish(input, {
        id: '00000000-0000-4000-8000-000000000008',
        revision: 1,
        startedAt: 3000,
        deadline: 6000,
        finishedAt: 4000,
        phase: 'succeeded',
        result: {
          kind: 'preview',
          selected: [{ issue: 1, reason: 'Next', includeCodeFromIssues: [] }],
          rejected: [{ issue: 2, reason: 'Not ready' }],
          input: {
            issues: [
              { number: 1, title: 'Issue 1', parents: [], blockers: [] },
              { number: 2, title: 'Issue 2', parents: [], blockers: [] },
            ],
          },
        },
      });
      const snapshot = (await app.inject('/api/v2/board')).json<FactoryV2Snapshot>();
      expect(snapshot.meta.currentPlanId).toBe('plan:00000000-0000-4000-8000-000000000008');
      expect(
        Object.values(snapshot.entities.actions).find((a) => a.kind === 'preview-plan')
          ?.availability.state
      ).toBe('available');
      const plan = (
        await app.inject('/api/v2/plans/plan%3A00000000-0000-4000-8000-000000000008')
      ).json();
      expect(plan.attempt).toMatchObject({
        phase: 'succeeded',
        result: {
          selected: [{ issueId: 'issue:rafaeltab/wallpaperdb/1' }],
          rejected: [{ issueId: 'issue:rafaeltab/wallpaperdb/2' }],
        },
      });
      expect(plan.entities.issues['issue:rafaeltab/wallpaperdb/1']).toBeDefined();
      await board.publish({ ...input, state: { ...input.state, revision: 1 } });
      expect(
        (
          await app.inject(
            `/api/v2/issues/search?q=Issue&limit=1&pageToken=${encodeURIComponent(page.nextPageToken)}`
          )
        ).json()
      ).toMatchObject({ code: 'stale-action' });
    } finally {
      await app.close();
    }
  }
);

it(
  'uses verified PR ancestry for linear stacks, stops at forks and retains cards after failed refresh',
  drivingAdapterUnitTests,
  async () => {
    const { pullObservation } = await import('./fixtures/v2.js');
    const input = {
      ...initial,
      observations: {
        state: 'current' as const,
        stale: false,
        observedAt: 2000,
        facts: {
          issues: [],
          pullRequests: [
            pullObservation(10),
            pullObservation(11),
            pullObservation(12),
            pullObservation(13),
          ],
          verifiedPrBases: [
            { base: 10, tip: 11 },
            { base: 11, tip: 12 },
            { base: 11, tip: 13 },
          ],
        },
      },
    };
    const board = await liveBoard({ scopeId: 'test', initial: input });
    const app = factoryServer(board);
    try {
      const before = (await app.inject('/api/v2/board')).json<FactoryV2Snapshot>();
      expect(Object.values(before.entities.stacks).map((s) => s.pullRequestIdsBaseToTip)).toEqual([
        ['pr:rafaeltab/wallpaperdb/10', 'pr:rafaeltab/wallpaperdb/11'],
      ]);
      expect(Object.values(before.entities.items)).toHaveLength(4);
      await board.publish({
        ...input,
        observations: {
          ...input.observations,
          state: 'error',
          failedAt: 5000,
          error: 'provider timeout',
        },
      });
      const after = (await app.inject('/api/v2/board')).json<FactoryV2Snapshot>();
      expect(Object.keys(after.entities.items)).toEqual(Object.keys(before.entities.items));
      expect(after.entities.sources['source:github']).toMatchObject({
        refresh: 'failed',
        observedAt: new Date(2000).toISOString(),
      });
      expect(Object.keys(after.entities.stacks)).toEqual(Object.keys(before.entities.stacks));
    } finally {
      await app.close();
    }
  }
);

it(
  'retains cyclic verified relationships beside a valid linear stack',
  capabilityTests,
  async () => {
    const { pullObservation } = await import('./fixtures/v2.js');
    const board = await boardCapability({
      scopeId: 'mixed-cyclic-stack',
      initial: {
        ...initial,
        observations: {
          state: 'current',
          stale: false,
          observedAt: 2000,
          facts: {
            issues: [],
            pullRequests: [10, 11, 12, 13].map((number) => pullObservation(number)),
            verifiedPrBases: [
              { base: 10, tip: 11 },
              { base: 11, tip: 10 },
              { base: 12, tip: 13 },
            ],
          },
        },
      },
    });
    const snapshot = board.snapshot();

    expect(Object.keys(snapshot.entities.stacks)).toEqual(['stack:12']);
    expect(snapshot.entities.stacks['stack:12'].pullRequestIdsBaseToTip).toEqual([
      'pr:rafaeltab/wallpaperdb/12',
      'pr:rafaeltab/wallpaperdb/13',
    ]);
    expect(Object.keys(snapshot.entities.pullRequests)).toEqual([
      'pr:rafaeltab/wallpaperdb/10',
      'pr:rafaeltab/wallpaperdb/11',
      'pr:rafaeltab/wallpaperdb/12',
      'pr:rafaeltab/wallpaperdb/13',
    ]);
    expect(Object.keys(snapshot.entities.relationships)).toEqual([
      'relationship:pr-base/10/11',
      'relationship:pr-base/11/10',
      'relationship:pr-base/12/13',
    ]);
    expect(snapshot.meta.diagnostics).toEqual([
      {
        code: 'cyclic-stack',
        message: 'Cyclic or ambiguous stack evidence is shown as independent PRs.',
      },
    ]);
  }
);

it('retains verified stack evidence until its ancestry is withdrawn', capabilityTests, async () => {
  const { pullObservation } = await import('./fixtures/v2.js');
  const facts = {
    issues: [],
    pullRequests: [pullObservation(10), pullObservation(11)],
    verifiedPrBases: [{ base: 10, tip: 11 }],
  };
  const input = {
    ...initial,
    observations: { state: 'current' as const, stale: false, observedAt: 2000, facts },
  };
  const board = await boardCapability({ scopeId: 'stack-reconfirmation', initial: input });
  const relationship = 'relationship:pr-base/10/11';
  const stack = 'stack:10';
  const before = board.snapshot();
  const evidence = { state: 'known', observedAt: new Date(2000).toISOString() };
  expect(before.entities.relationships[relationship]).toMatchObject({ evidence });
  expect(before.entities.stacks[stack]).toMatchObject({ evidence });

  await Effect.runPromise(
    board.publish({ ...input, observations: { ...input.observations, observedAt: 3000 } })
  );
  const reconfirmed = board.snapshot();
  expect(reconfirmed.entities.sources['source:github'].observedAt).toBe(
    new Date(3000).toISOString()
  );
  expect(reconfirmed.entities.relationships[relationship]).toEqual(
    before.entities.relationships[relationship]
  );
  expect(reconfirmed.entities.stacks[stack]).toEqual(before.entities.stacks[stack]);

  await Effect.runPromise(
    board.publish({
      ...input,
      observations: {
        ...input.observations,
        observedAt: 4000,
        facts: { ...facts, verifiedPrBases: [] },
      },
    })
  );
  expect(board.snapshot().entities.relationships[relationship]).toBeUndefined();
  expect(board.snapshot().entities.stacks[stack]).toBeUndefined();
  const changes = board.changes(reconfirmed.cursor);
  if (!('kind' in changes) || changes.kind !== 'changes') throw new Error('Missing changes');
  expect(changes.batches.flatMap((batch) => batch.changes)).toEqual(
    expect.arrayContaining([
      { table: 'relationships', operation: 'remove', id: relationship },
      { table: 'stacks', operation: 'remove', id: stack },
    ])
  );
});

it.each(['relationship:parent/2/1', 'relationship:prerequisite/3/1'] as const)(
  'retains reconfirmed evidence for %s',
  capabilityTests,
  async (id) => {
    const { issueObservation } = await import('./fixtures/v2.js');
    const input = {
      ...initial,
      observations: {
        state: 'current' as const,
        stale: false,
        observedAt: 2000,
        facts: {
          issues: [
            issueObservation(1, {
              parents: [2],
              nativeParent: 2,
              blockers: [3],
              nativeBlockers: [3],
            }),
          ],
          pullRequests: [],
        },
      },
    };
    const board = await boardCapability({
      scopeId: 'issue-relationship-reconfirmation',
      initial: input,
    });
    const before = board.snapshot().entities.relationships[id];
    expect(before).toMatchObject({
      evidence: {
        state: 'known',
        value: 'github-native',
        observedAt: new Date(2000).toISOString(),
      },
    });
    await Effect.runPromise(
      board.publish({ ...input, observations: { ...input.observations, observedAt: 3000 } })
    );
    const after = board.snapshot();
    expect(after.entities.sources['source:github'].observedAt).toBe(new Date(3000).toISOString());
    expect(after.entities.relationships[id]).toEqual(before);
  }
);

it(
  'projects factory-verified prerequisites as satisfied while retaining parent grouping and policy-blocked starts',
  drivingAdapterUnitTests,
  async () => {
    const { issueObservation, pullObservation } = await import('./fixtures/v2.js');
    const input = {
      ...initial,
      state: { ...initial.state, paused: false },
      observations: {
        state: 'current' as const,
        stale: false,
        observedAt: 2000,
        facts: {
          issues: [
            issueObservation(1, {
              blockers: [2],
              parents: [9],
              evaluation: {
                allowed: true,
                blockersReady: true,
                verifiedAt: 2000,
                prerequisites: [
                  {
                    issue: 2,
                    pr: 42,
                    commit: 'a'.repeat(40),
                    parent: 'b'.repeat(40),
                    prBase: 'main',
                    basis: 'verified-unmerged',
                  },
                ],
              },
            }),
            issueObservation(2),
            issueObservation(3, {
              evaluation: {
                allowed: false,
                blockersReady: true,
                verifiedAt: 2000,
                prerequisites: [],
              },
            }),
          ],
          pullRequests: [pullObservation(42, { linkedIssues: [2] })],
        },
      },
    };
    const board = await liveBoard({ scopeId: 'test', initial: input });
    const app = factoryServer(board);
    try {
      const snapshot = (await app.inject('/api/v2/board')).json<FactoryV2Snapshot>();
      expect(snapshot.entities.issues['issue:rafaeltab/wallpaperdb/1'].eligibility.state).toBe(
        'allowed'
      );
      expect(snapshot.entities.relationships['relationship:prerequisite/2/1']).toMatchObject({
        satisfaction: {
          state: 'satisfied',
          basis: 'verified-unmerged',
          pullRequestId: 'pr:rafaeltab/wallpaperdb/42',
          comparison: { headOid: 'a'.repeat(40), baseOid: 'b'.repeat(40), baseRef: 'main' },
        },
      });
      expect(
        snapshot.entities.actions['action:start/issue:rafaeltab/wallpaperdb/3'].availability.state
      ).toBe('disabled');
      expect(snapshot.entities.relationships['relationship:parent/9/1'].kind).toBe('parent');
    } finally {
      await app.close();
    }
  }
);

it(
  'projects landed prerequisite evidence only when the first matching pull request has the verified head',
  capabilityTests,
  async () => {
    const { issueObservation, pullObservation } = await import('./fixtures/v2.js');
    const head = 'a'.repeat(40);
    const base = 'c'.repeat(40);
    const pull = pullObservation(42, { state: 'MERGED', head, base, baseBranch: 'stack-parent' });
    const observations = {
      state: 'current' as const,
      stale: false,
      observedAt: 3000,
      facts: {
        issues: [
          issueObservation(1, {
            blockers: [2],
            nativeBlockers: [2],
            evaluation: {
              allowed: true,
              blockersReady: true,
              verifiedAt: 2000,
              prerequisites: [{ issue: 2, pr: 42, commit: head, basis: 'verified-landed' }],
            },
          }),
        ],
        pullRequests: [pull],
      },
    };
    const board = await boardCapability({
      scopeId: 'landed-prerequisite',
      initial: { ...initial, observations },
    });

    const relationshipId = 'relationship:prerequisite/2/1';
    expect(board.snapshot().entities.relationships[relationshipId]).toMatchObject({
      evidence: {
        state: 'known',
        value: 'github-native',
        observedAt: new Date(3000).toISOString(),
      },
      satisfaction: {
        state: 'satisfied',
        basis: 'verified-landed',
        pullRequestId: 'pr:rafaeltab/wallpaperdb/42',
        comparison: { headOid: head, baseOid: base, baseRef: 'stack-parent' },
        verifiedAt: new Date(2000).toISOString(),
      },
    });

    await Effect.runPromise(
      board.publish({
        ...initial,
        observations: {
          ...observations,
          observedAt: 4000,
          facts: {
            ...observations.facts,
            pullRequests: [{ ...pull, head: 'd'.repeat(40) }, pull],
          },
        },
      })
    );
    expect(board.snapshot().entities.relationships[relationshipId]).toHaveProperty('satisfaction', {
      state: 'unknown',
      reasons: [
        { code: 'unverified', message: 'Current-tree prerequisite verification is unavailable.' },
      ],
    });
  }
);

it(
  'counts parked questions and manual recovery once, keeps automatic recovery out of attention and omits private paths',
  drivingAdapterUnitTests,
  async () => {
    const { issueObservation, pullObservation } = await import('./fixtures/v2.js');
    const intent = {
      id: 'owner-1',
      issue: 1,
      issueUrl: 'https://github.com/rafaeltab/wallpaperdb/issues/1',
      base: 'b'.repeat(40),
      context: 'private prompt',
      branch: 'private-branch',
      createdAt: 1000,
      expectedStage: 'implementation' as const,
    };
    const input: ScheduleSnapshot = {
      ...initial,
      state: { ...initial.state, admissions: [{ issue: 1, base: intent.base, context: '' }] },
      jobs: [
        {
          kind: 'job',
          intent,
          elapsedMs: 100,
          execution: {
            kind: 'found',
            threadId: 't1',
            status: 'waiting',
            worktree: '/private/worktree',
            branch: 'private-branch',
            model: 'gpt-6.1-sol',
          },
          delivery: {
            stage: 'implementation',
            commit: intent.base,
            ready: false,
            landed: false,
            active: false,
            question: { id: 'q1', text: 'Choose a behavior' },
          },
        },
      ],
      localWork: [
        {
          intent,
          control: {
            revision: 0,
            cancelled: false,
            claimed: [],
            parked: { index: 0, question: { id: 'q1', text: 'Choose a behavior' } },
          },
        },
      ],
      observations: {
        state: 'current',
        stale: false,
        observedAt: 2000,
        facts: {
          issues: [issueObservation(1)],
          pullRequests: [pullObservation(42), pullObservation(43)],
        },
      },
      recoveries: [
        {
          issue: 2,
          pr: 'https://github.com/rafaeltab/wallpaperdb/pull/42',
          progress: 'Conflict at /private/worktree',
          active: true,
          phase: 'resolving',
        },
        {
          issue: 3,
          pr: 'https://github.com/rafaeltab/wallpaperdb/pull/43',
          progress: 'Reconcile /private/worktree',
          active: false,
          phase: 'manual-recovery',
        },
      ],
    };
    const board = await liveBoard({ scopeId: 'test', initial: input });
    const app = factoryServer(board);
    try {
      const response = await app.inject('/api/v2/board');
      const snapshot = response.json<FactoryV2Snapshot>();
      expect(
        Object.values(snapshot.entities.items).filter((i) => i.attention.state === 'required')
      ).toHaveLength(2);
      expect(snapshot.entities.items['item:pr:rafaeltab/wallpaperdb/42'].attention.state).toBe(
        'none'
      );
      expect(snapshot.meta.factory).toMatchObject({
        concurrency: { occupied: 1 },
        admission: { consumed: 1 },
      });
      expect(response.body).not.toContain('/private/worktree');
      expect(response.body).not.toContain('private prompt');
      const card = Object.values(snapshot.entities.items).find(
        (i) => i.status.code === 'awaiting-answer'
      );
      if (!card) throw new Error('Parked card absent');
      expect(
        (
          await app.inject({
            url: `/api/v2/items/${encodeURIComponent(card.id)}`,
            headers: { 'if-match': `"${card.version}"` },
          })
        ).json()
      ).toMatchObject({ questions: [{ id: 'q1', text: 'Choose a behavior' }] });
    } finally {
      await app.close();
    }
  }
);

function configureCommand(board: Board) {
  const action = Object.values(board.snapshot().entities.actions).find(
    (action) => action.kind === 'configure'
  );
  if (action?.availability.state !== 'available') throw new Error('Configure unavailable');
  return {
    commandId: '00000000-0000-4000-8000-000000000009',
    actionId: action.id,
    precondition: action.availability.precondition,
    kind: 'configure',
    payload: {
      paused: false,
      concurrency: { kind: 'limited', maximum: 1 },
      admissionAllowance: { kind: 'limited', maximum: 3 },
    },
  } as const;
}

it(
  'discards an ambiguously accepted request when a different payload owns its command ID',
  capabilityTests,
  async () => {
    const durable = controlledBoardStore();
    const winner = await boardCapability({ scopeId: 'command-authority', initial, store: durable });
    const request = configureCommand(winner);
    const winningRequest = { ...request, payload: { ...request.payload, paused: true } };
    const claim = vi.fn(durable.claim);
    const execute = vi.fn<BoardCommands['execute']>(() =>
      Effect.succeed({ state: 'succeeded', result: null, reasons: [] })
    );
    const failure = new Unavailable({ operation: 'accept', cause: null });
    const board = await boardCapability({
      scopeId: 'command-authority',
      initial,
      store: {
        ...durable,
        claim,
        accept: () => winner.submit(winningRequest).pipe(Effect.andThen(Effect.fail(failure))),
      },
      commands: { execute },
    });

    await expect(Effect.runPromise(board.submit(request))).rejects.toMatchObject({
      _tag: 'Unavailable',
      operation: 'accept',
    });
    await Effect.runPromise(board.processPending());

    expect(claim).not.toHaveBeenCalled();
    expect(execute).not.toHaveBeenCalled();
    expect(board.hasPending()).toBe(false);
    expect(await Effect.runPromise(board.receipt(request.commandId))).toMatchObject({
      state: 'accepted',
      version: '1',
    });
    expect(await Effect.runPromise(board.submit(request))).toMatchObject({
      reason: 'command-id-reused',
    });
  }
);

it(
  'persists an uncertain execution outcome after a failed receipt write without executing again',
  capabilityTests,
  async () => {
    const durable = controlledBoardStore();
    const execute = vi.fn<BoardCommands['execute']>(() =>
      Effect.fail(new Unavailable({ operation: 'execute', cause: null }))
    );
    const finish = vi
      .fn(durable.finish)
      .mockImplementationOnce(() =>
        Effect.fail(new Unavailable({ operation: 'finish', cause: null }))
      );
    const board = await boardCapability({
      scopeId: 'uncertain-execution',
      initial,
      store: { ...durable, finish },
      commands: { execute },
    });
    const request = configureCommand(board);
    expect(await Effect.runPromise(board.submit(request))).toMatchObject({ kind: 'accepted' });

    await expect(Effect.runPromise(board.processPending())).rejects.toMatchObject({
      _tag: 'Unavailable',
      operation: 'finish',
    });
    expect(await Effect.runPromise(board.receipt(request.commandId))).toMatchObject({
      state: 'running',
      version: '2',
    });
    expect(board.hasPending()).toBe(true);

    await Effect.runPromise(board.processPending());

    expect(await Effect.runPromise(board.receipt(request.commandId))).toMatchObject({
      state: 'uncertain',
      version: '3',
      completedAt: null,
      reasons: [{ code: 'execution-unavailable' }],
    });
    expect(execute).toHaveBeenCalledTimes(1);
    expect(board.hasPending()).toBe(false);
  }
);

it(
  'rejects an interrupted command that never started and prevents its old worker from executing it',
  drivingAdapterIntegrationTests,
  async () => {
    const { mkdtemp, rm } = await import('node:fs/promises');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const { sqliteBoard } = await import('../src/adapters/store/index.js');
    const directory = await mkdtemp(join(tmpdir(), 'v2-command-claim-'));
    let executed = 0;
    const commands = {
      execute: () =>
        Effect.sync(() => {
          executed++;
          return { state: 'succeeded' as const, result: null, reasons: [] };
        }),
    };
    const store = sqliteBoard(directory);
    const first = await liveBoard({
      scopeId: 'test',
      initial,
      store,
      commands,
      autoExecute: false,
    });
    const app = factoryServer(first);
    try {
      const snapshot = (await app.inject('/api/v2/board')).json<FactoryV2Snapshot>();
      const action = Object.values(snapshot.entities.actions).find((a) => a.kind === 'configure');
      if (action?.availability.state !== 'available') throw new Error('Configure missing');
      const command = {
        commandId: '00000000-0000-4000-8000-000000000009',
        actionId: action.id,
        precondition: action.availability.precondition,
        kind: 'configure',
        payload: {
          paused: false,
          concurrency: { kind: 'limited', maximum: 1 },
          admissionAllowance: { kind: 'limited', maximum: 3 },
        },
      };
      expect(
        (await app.inject({ method: 'POST', url: '/api/v2/commands', payload: command })).statusCode
      ).toBe(202);
      const reopened = await liveBoard({ scopeId: 'test', initial, store, commands });
      const second = factoryServer(reopened);
      try {
        expect(
          (
            await second.inject({ method: 'POST', url: '/api/v2/commands', payload: command })
          ).json()
        ).toMatchObject({
          state: 'rejected',
          completedAt: expect.any(String),
          reasons: [{ code: 'interrupted-before-start' }],
        });
        await first.execute();
        await reopened.idle();
        expect(executed).toBe(0);
        expect((await second.inject(`/api/v2/commands/${command.commandId}`)).json()).toMatchObject(
          {
            state: 'rejected',
          }
        );
      } finally {
        await second.close();
      }
    } finally {
      await app.close();
      await rm(directory, { recursive: true, force: true });
    }
  }
);

it.each([
  { name: 'build' },
  { startedAt: '2026-11-06T12:01:00Z' },
  { completedAt: '2026-11-06T12:02:00Z' },
])(
  'invalidates item details when an individual check changes %j without changing the card status',
  drivingAdapterUnitTests,
  async (change) => {
    const { pullObservation } = await import('./fixtures/v2.js');
    const pr = pullObservation(42, {
      checkRuns: [
        {
          id: 'C1',
          name: 'typecheck',
          state: 'passed',
          url: null,
          head: 'a'.repeat(40),
          startedAt: null,
          completedAt: null,
        },
      ],
      ci: 'SUCCESS',
    });
    const input = {
      ...initial,
      observations: {
        state: 'current' as const,
        stale: false,
        observedAt: 2000,
        facts: { issues: [], pullRequests: [pr] },
      },
    };
    const board = await liveBoard({ scopeId: 'test', initial: input });
    const app = factoryServer(board);
    try {
      const before = (await app.inject('/api/v2/board')).json<FactoryV2Snapshot>();
      const card = Object.values(before.entities.items)[0];
      await board.publish({
        ...input,
        observations: {
          ...input.observations,
          facts: {
            issues: [],
            pullRequests: [
              {
                ...pr,
                checkRuns: [{ ...requireFixture(pr.checkRuns, 'pr.checkRuns')[0], ...change }],
              },
            ],
          },
        },
      });
      expect(
        (
          await app.inject({
            url: `/api/v2/items/${encodeURIComponent(card.id)}`,
            headers: { 'if-match': `"${card.version}"` },
          })
        ).statusCode
      ).toBe(412);
      const current = Object.values(
        (await app.inject('/api/v2/board')).json<FactoryV2Snapshot>().entities.items
      )[0];
      expect(
        (
          await app.inject({
            url: `/api/v2/items/${encodeURIComponent(card.id)}`,
            headers: { 'if-match': `"${current.version}"` },
          })
        ).json()
      ).toMatchObject({ checkRuns: { state: 'known', value: [change] } });
    } finally {
      await app.close();
    }
  }
);

it(
  'removes historical questions from ready Project items after the job advances',
  drivingAdapterUnitTests,
  async () => {
    const { parkedSnapshot, pullObservation } = await import('./fixtures/v2.js');
    const pull = pullObservation(42, { linkedIssues: [1] });
    const input = { ...parkedSnapshot(pull, true) };
    const source = input.jobs[0];
    if (source.kind !== 'job' || source.execution.kind !== 'found') throw new Error('Missing job');
    input.jobs = [
      {
        ...source,
        stageIndex: 5,
        resume: undefined,
        execution: { ...source.execution, status: 'completed', answeredQuestions: ['q1'] },
        delivery: {
          stage: 'ci',
          commit: pull.head,
          ready: true,
          landed: false,
          active: false,
          pr: { kind: 'found', url: pull.url, commit: pull.head, ready: true, landed: false },
        },
      },
    ];
    const board = await liveBoard({ scopeId: 'test', initial: input });
    const itemId = 'item:pr:rafaeltab/wallpaperdb/42';
    const snapshot = board.snapshot();
    expect(snapshot.entities.items[itemId]).toMatchObject({
      status: { code: 'ready' },
      attention: { state: 'none' },
    });
    expect(snapshot.entities.jobs['job:rafaeltab/wallpaperdb/1'].question).toBeNull();
    expect(board.details(itemId)).toMatchObject({
      questions: [],
    });
    expect(input.localWork[0].control.parked?.question.id).toBe('q1');
  }
);

it.each(['delivery', 'retained-current-stage'] as const)(
  'shows a current question using %s evidence rather than an older parked question',
  drivingAdapterUnitTests,
  async (evidence) => {
    const { parkedSnapshot, pullObservation } = await import('./fixtures/v2.js');
    const input = { ...parkedSnapshot(pullObservation(42, { linkedIssues: [1] }), true) };
    const source = input.jobs[0];
    if (source.kind !== 'job' || !source.delivery) throw new Error('Missing job');
    const question = { id: 'q2', text: 'Choose the next behavior' };
    input.jobs = [
      {
        ...source,
        stageIndex: 1,
        delivery: { ...source.delivery, question: evidence === 'delivery' ? question : undefined },
      },
    ];
    if (evidence === 'retained-current-stage')
      input.localWork = input.localWork.map((work) => ({
        ...work,
        control: { ...work.control, parked: { index: 1, question } },
      }));
    const board = await liveBoard({ scopeId: 'test', initial: input });
    const itemId = 'item:pr:rafaeltab/wallpaperdb/42';
    expect(board.snapshot().entities.items[itemId]).toMatchObject({
      status: { code: 'awaiting-answer' },
      attention: { state: 'required' },
    });
    expect(board.snapshot().entities.jobs['job:rafaeltab/wallpaperdb/1'].question).toEqual({
      id: 'q2',
      summary: question.text,
    });
    expect(board.details(itemId)).toMatchObject({ questions: [{ id: 'q2', text: question.text }] });
  }
);

it(
  'changes the Project item version when a continuation asks a new question',
  drivingAdapterUnitTests,
  async () => {
    const { parkedSnapshot, pullObservation } = await import('./fixtures/v2.js');
    const input = parkedSnapshot(pullObservation(42, { linkedIssues: [1] }), true);
    const source = input.jobs[0];
    if (source.kind !== 'job' || !source.delivery) throw new Error('Missing job');
    const board = await liveBoard({ scopeId: 'test', initial: input });
    const itemId = 'item:pr:rafaeltab/wallpaperdb/42';
    const before = board.snapshot().entities.items[itemId];
    expect(board.details(itemId)).toMatchObject({ questions: [{ id: 'q1' }] });
    await board.publish({
      ...input,
      jobs: [
        {
          ...source,
          stageIndex: 1,
          resume: undefined,
          delivery: {
            ...source.delivery,
            question: { id: 'q2', text: 'Choose the next behavior' },
          },
        },
      ],
    });
    const after = board.snapshot().entities.items[itemId];
    expect(after.status.code).toBe('awaiting-answer');
    expect(after.version).not.toBe(before.version);
    expect(board.details(itemId)).toMatchObject({
      itemVersion: after.version,
      questions: [{ id: 'q2', text: 'Choose the next behavior' }],
    });
  }
);

it(
  'keeps a parked owning job visible when its bound PR is closed',
  drivingAdapterUnitTests,
  async () => {
    const { parkedSnapshot, pullObservation } = await import('./fixtures/v2.js');
    const input = parkedSnapshot(pullObservation(42, { state: 'CLOSED', linkedIssues: [1] }), true);
    const board = await liveBoard({ scopeId: 'test', initial: input });
    const app = factoryServer(board);
    try {
      const snapshot = (await app.inject('/api/v2/board')).json<FactoryV2Snapshot>();
      const card = snapshot.entities.items['item:pr:rafaeltab/wallpaperdb/42'];
      expect(card).toMatchObject({
        attention: { state: 'required' },
        jobIds: ['job:rafaeltab/wallpaperdb/1'],
      });
      expect(card.actionIds).toContain('action:resume/job:rafaeltab/wallpaperdb/1');
      expect(
        (
          await app.inject({
            url: `/api/v2/items/${encodeURIComponent(card.id)}`,
            headers: { 'if-match': `"${card.version}"` },
          })
        ).json()
      ).toMatchObject({ questions: [{ id: 'q1', text: 'Choose a behavior' }] });
    } finally {
      await app.close();
    }
  }
);

it(
  'suppresses an issue card only while its confirmed PR card is visible',
  capabilityTests,
  async () => {
    const { issueObservation, pullObservation } = await import('./fixtures/v2.js');
    const hidden = pullObservation(41, { state: 'CLOSED', linkedIssues: [1] });
    const other = pullObservation(42);
    const facts = {
      issues: [issueObservation(1), issueObservation(2)],
      pullRequests: [hidden, other],
    };
    const input = {
      ...initial,
      observations: { state: 'current' as const, stale: false, observedAt: 2000, facts },
    };
    const board = await boardCapability({ scopeId: 'visible-pr-association', initial: input });
    expect(Object.keys(board.snapshot().entities.items)).toEqual([
      'item:pr:rafaeltab/wallpaperdb/42',
      'item:issue:rafaeltab/wallpaperdb/1',
      'item:issue:rafaeltab/wallpaperdb/2',
    ]);
    expect(board.snapshot().entities.items['item:issue:rafaeltab/wallpaperdb/1'].section).toBe(
      'planned'
    );
    await Effect.runPromise(
      board.publish({
        ...input,
        observations: {
          ...input.observations,
          observedAt: 3000,
          facts: { ...facts, pullRequests: [{ ...hidden, state: 'OPEN' }, other] },
        },
      })
    );
    expect(Object.keys(board.snapshot().entities.items)).toEqual([
      'item:pr:rafaeltab/wallpaperdb/41',
      'item:pr:rafaeltab/wallpaperdb/42',
      'item:issue:rafaeltab/wallpaperdb/2',
    ]);
  }
);

it(
  'keeps a closed PR visible until its owning job no longer needs manual recovery',
  capabilityTests,
  async () => {
    const { parkedSnapshot, pullObservation } = await import('./fixtures/v2.js');
    const input = parkedSnapshot(pullObservation(42, { state: 'CLOSED', linkedIssues: [1] }), true);
    const source = input.jobs[0];
    if (source.kind !== 'job' || source.execution.kind !== 'found' || !source.delivery)
      throw new Error('Missing job');
    const job = {
      ...source,
      resume: undefined,
      execution: { ...source.execution, status: 'completed' as const },
      delivery: { ...source.delivery, question: undefined },
    };
    const board = await boardCapability({
      scopeId: 'closed-pr-recovery',
      initial: {
        ...input,
        localWork: [],
        jobs: [{ ...job, delivery: { ...job.delivery, activity: 'manual-recovery' } }],
      },
    });
    const id = 'item:pr:rafaeltab/wallpaperdb/42';
    expect(board.snapshot().entities.items[id]).toMatchObject({
      status: { code: 'manual-recovery', active: false },
      attention: { state: 'required' },
    });
    expect(board.snapshot().entities.jobs['job:rafaeltab/wallpaperdb/1'].question).toBeNull();

    await Effect.runPromise(board.publish({ ...input, localWork: [], jobs: [job] }));
    const resolved = board.snapshot();
    expect(resolved.entities.items[id]).toBeUndefined();
    expect(resolved.entities.pullRequests['pr:rafaeltab/wallpaperdb/42']).toBeDefined();
    expect(resolved.entities.jobs['job:rafaeltab/wallpaperdb/1']).toBeDefined();
  }
);

it(
  'clears a cancelled job question from attention while retaining independent recovery obligations',
  drivingAdapterUnitTests,
  async () => {
    const { parkedSnapshot, pullObservation } = await import('./fixtures/v2.js');
    const input = parkedSnapshot(pullObservation(42, { linkedIssues: [1] }), true);
    const board = await liveBoard({ scopeId: 'test', initial: input });
    const app = factoryServer(board);
    const itemId = 'item:pr:rafaeltab/wallpaperdb/42';
    try {
      expect(
        (await app.inject('/api/v2/board')).json<FactoryV2Snapshot>().entities.items[itemId]
      ).toMatchObject({ status: { code: 'awaiting-answer' }, attention: { state: 'required' } });
      const cancelled = {
        ...input,
        localWork: input.localWork.map((work) => ({
          ...work,
          control: { ...work.control, cancelled: true },
        })),
      };
      await board.publish(cancelled);
      const snapshot = (await app.inject('/api/v2/board')).json<FactoryV2Snapshot>();
      expect(snapshot.entities.jobs['job:rafaeltab/wallpaperdb/1']).toMatchObject({
        cancelled: true,
        question: { id: 'q1' },
      });
      expect(snapshot.entities.items[itemId]).toMatchObject({
        status: { code: 'cancelled' },
        attention: { state: 'none' },
      });
      await board.publish({
        ...cancelled,
        recoveries: [
          {
            issue: 2,
            pr: 'https://github.com/rafaeltab/wallpaperdb/pull/42',
            progress: 'Independent recovery',
            active: false,
            phase: 'manual-recovery',
          },
        ],
      });
      expect(
        (await app.inject('/api/v2/board')).json<FactoryV2Snapshot>().entities.items[itemId]
      ).toMatchObject({ status: { code: 'manual-recovery' }, attention: { state: 'required' } });
    } finally {
      await app.close();
    }
  }
);

it(
  'shows an unbound parked job alongside another PR associated with its issue',
  drivingAdapterUnitTests,
  async () => {
    const { parkedSnapshot, pullObservation } = await import('./fixtures/v2.js');
    const input = parkedSnapshot(pullObservation(42, { linkedIssues: [1] }), false);
    const board = await liveBoard({ scopeId: 'test', initial: input });
    const app = factoryServer(board);
    try {
      const snapshot = (await app.inject('/api/v2/board')).json<FactoryV2Snapshot>();
      expect(snapshot.entities.items['item:issue:rafaeltab/wallpaperdb/1']).toMatchObject({
        section: 'working',
        attention: { state: 'required' },
        jobIds: ['job:rafaeltab/wallpaperdb/1'],
      });
      expect(snapshot.entities.items['item:pr:rafaeltab/wallpaperdb/42'].jobIds).toEqual([]);
      expect(
        Object.values(snapshot.entities.items).filter((i) =>
          i.jobIds.includes('job:rafaeltab/wallpaperdb/1')
        )
      ).toHaveLength(1);
    } finally {
      await app.close();
    }
  }
);

it(
  'keeps attention unknown for historical recovery without structured progress',
  drivingAdapterUnitTests,
  async () => {
    const { pullObservation } = await import('./fixtures/v2.js');
    const input: ScheduleSnapshot = {
      ...initial,
      observations: {
        state: 'current',
        stale: false,
        observedAt: 2000,
        facts: { issues: [], pullRequests: [pullObservation(42)] },
      },
      recoveries: [
        {
          issue: 1,
          pr: 'https://github.com/rafaeltab/wallpaperdb/pull/42',
          progress: 'Retained historical recovery',
          active: false,
        },
      ],
    };
    const board = await liveBoard({ scopeId: 'test', initial: input });
    const app = factoryServer(board);
    try {
      expect(
        (await app.inject('/api/v2/board')).json<FactoryV2Snapshot>().entities.items[
          'item:pr:rafaeltab/wallpaperdb/42'
        ]
      ).toMatchObject({
        status: { code: 'unknown', active: false },
        attention: { state: 'unknown' },
      });
      await board.publish({
        ...input,
        recoveries: input.recoveries?.map((r) => ({ ...r, active: true, phase: 'resolving' })),
      });
      expect(
        (await app.inject('/api/v2/board')).json<FactoryV2Snapshot>().entities.items[
          'item:pr:rafaeltab/wallpaperdb/42'
        ]
      ).toMatchObject({
        status: { code: 'restacking', active: true },
        attention: { state: 'none' },
      });
    } finally {
      await app.close();
    }
  }
);

it(
  'distinguishes failed CI that needs a person from an owned automatic repair',
  drivingAdapterUnitTests,
  async () => {
    const { parkedSnapshot, pullObservation } = await import('./fixtures/v2.js');
    const pull = pullObservation(42, { ci: 'FAILURE' });
    const input: ScheduleSnapshot = {
      ...initial,
      observations: {
        state: 'current',
        stale: false,
        observedAt: 2000,
        facts: { issues: [], pullRequests: [pull] },
      },
    };
    const board = await liveBoard({ scopeId: 'test', initial: input });
    const app = factoryServer(board);
    try {
      expect(
        (await app.inject('/api/v2/board')).json<FactoryV2Snapshot>().entities.items[
          'item:pr:rafaeltab/wallpaperdb/42'
        ]
      ).toMatchObject({
        status: { code: 'ci-failed' },
        attention: { state: 'required', reasons: [{ code: 'ci-failed' }] },
      });
      const owned = parkedSnapshot(pull, true);
      await board.publish({
        ...owned,
        localWork: owned.localWork.map((w) => ({
          ...w,
          control: { ...w.control, parked: undefined },
        })),
        jobs: owned.jobs.map((j) =>
          j.kind === 'job'
            ? {
                ...j,
                delivery: {
                  ...requireFixture(j.delivery, 'j.delivery'),
                  question: undefined,
                  active: true,
                  activity: 'repairing',
                },
              }
            : j
        ),
      });
      expect(
        (await app.inject('/api/v2/board')).json<FactoryV2Snapshot>().entities.items[
          'item:pr:rafaeltab/wallpaperdb/42'
        ]
      ).toMatchObject({
        status: { code: 'repairing-ci' },
        attention: { state: 'none' },
      });
    } finally {
      await app.close();
    }
  }
);

it.each([
  { change: 'linked lifecycle', expected: 'stale' },
  { change: 'linked association', expected: 'stale' },
  { change: 'unrelated lifecycle', expected: 'current' },
] as const)(
  'qualifies preview applicability after $change changes',
  drivingAdapterUnitTests,
  async ({ change, expected }) => {
    const { issueObservation, pullObservation } = await import('./fixtures/v2.js');
    const observed = issueObservation(1, { pullRequests: [8] }),
      linked = pullObservation(8, { linkedIssues: [1] }),
      other = pullObservation(9);
    const input: ScheduleSnapshot = {
      ...initial,
      observations: {
        state: 'current',
        stale: false,
        observedAt: 1000,
        facts: { issues: [observed], pullRequests: [linked, other] },
      },
    };
    const attempt: PlanningAttempt = {
      id: '00000000-0000-4000-8000-000000000081',
      revision: 1,
      startedAt: 1000,
      deadline: 5000,
      finishedAt: 2000,
      phase: 'succeeded',
    };
    const attempts: AttemptStore = {
      pending: () => Effect.succeed(undefined),
      get: (id) => Effect.succeed(id === attempt.id ? attempt : undefined),
      create: () => Effect.succeed(false),
      save: () => Effect.succeed(false),
    };
    const board = await liveBoard({
      scopeId: 'test',
      initial: input,
      attempts,
      commands: {
        execute: () =>
          Effect.succeed({
            state: 'succeeded',
            result: { planId: `plan:${attempt.id}` },
            reasons: [],
          }),
      },
    });
    const app = factoryServer(board);
    try {
      const before = (await app.inject('/api/v2/board')).json<FactoryV2Snapshot>();
      const preview = Object.values(before.entities.actions).find((a) => a.kind === 'preview-plan');
      if (preview?.availability.state !== 'available') throw new Error('Preview unavailable');
      expect(
        (
          await app.inject({
            method: 'POST',
            url: '/api/v2/commands',
            payload: {
              commandId: '00000000-0000-4000-8000-000000000082',
              actionId: preview.id,
              precondition: preview.availability.precondition,
              kind: 'preview-plan',
              payload: {},
            },
          })
        ).statusCode
      ).toBe(202);
      await board.idle();
      await board.publish(input, attempt);
      const url = `/api/v2/plans/${encodeURIComponent(`plan:${attempt.id}`)}`;
      const current = (await app.inject(url)).json();
      expect(current.attempt.applicability).toBe('current');
      await board.publish(
        {
          ...input,
          observations: {
            ...input.observations,
            observedAt: 2000,
            facts: {
              issues: [{ ...observed, pullRequests: change === 'linked association' ? [9] : [8] }],
              pullRequests: [
                { ...linked, state: change === 'linked lifecycle' ? 'MERGED' : 'OPEN' },
                { ...other, state: change === 'unrelated lifecycle' ? 'CLOSED' : 'OPEN' },
              ],
            },
          },
        },
        attempt
      );
      const after = (await app.inject(url)).json();
      expect(after.attempt.basis).toEqual(current.attempt.basis);
      expect(after.attempt.applicability).toBe(expected);
    } finally {
      await app.close();
    }
  }
);

it.each([
  { field: 'projectPriority', projectField: 'priority', next: 'P0' },
  { field: 'projectSize', projectField: 'size', next: 'XL' },
  { field: 'projectStatus', projectField: 'status', next: 'In Progress' },
] as const)(
  'retains a preview basis and invalidates changed $field before historical lookup',
  drivingAdapterIntegrationTests,
  async (change) => {
    const { mkdtemp, rm } = await import('node:fs/promises');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const { sqliteBoard } = await import('../src/adapters/store/index.js');
    const directory = await mkdtemp(join(tmpdir(), 'v2-plan-basis-'));
    const { issueObservation } = await import('./fixtures/v2.js');
    const observed = issueObservation(1, {
      projectPriority: 'P2',
      projectSize: 'M',
      projectDetails: {
        projectId: 'P1',
        status: { id: 'planned', name: 'Planned', rank: null },
        priority: { id: 'P2', name: 'P2', rank: 2 },
        size: { id: 'M', name: 'M', rank: 2 },
      },
    });
    const input: ScheduleSnapshot = {
      ...initial,
      observations: {
        state: 'current',
        stale: false,
        observedAt: 1000,
        facts: { issues: [observed], pullRequests: [] },
      },
    };
    const old: PlanningAttempt = {
      id: '00000000-0000-4000-8000-000000000011',
      revision: 1,
      startedAt: 1000,
      deadline: 5000,
      finishedAt: 2000,
      phase: 'succeeded',
    };
    const attempts: AttemptStore = {
      pending: () => Effect.succeed(undefined),
      get: (id) => Effect.succeed(id === old.id ? old : undefined),
      create: () => Effect.succeed(false),
      save: () => Effect.succeed(false),
    };
    const board = await liveBoard({
      scopeId: 'test',
      initial: input,
      store: sqliteBoard(directory),
      attempts,
      commands: {
        execute: () =>
          Effect.succeed({ state: 'succeeded', result: { planId: `plan:${old.id}` }, reasons: [] }),
      },
    });
    const app = factoryServer(board);
    try {
      const before = (await app.inject('/api/v2/board')).json<FactoryV2Snapshot>();
      const preview = Object.values(before.entities.actions).find((a) => a.kind === 'preview-plan');
      if (preview?.availability.state !== 'available') throw new Error('Preview unavailable');
      expect(
        (
          await app.inject({
            method: 'POST',
            url: '/api/v2/commands',
            payload: {
              commandId: '00000000-0000-4000-8000-000000000012',
              actionId: preview.id,
              precondition: preview.availability.precondition,
              kind: 'preview-plan',
              payload: {},
            },
          })
        ).statusCode
      ).toBe(202);
      await board.idle();
      await board.publish(input, old);
      const url = `/api/v2/plans/${encodeURIComponent(`plan:${old.id}`)}`;
      const current = (await app.inject(url)).json();
      expect(current.attempt.basis).toMatchObject({
        boardCursor: before.cursor,
        controlVersion: before.meta.factory.version,
      });
      expect(current.attempt.applicability).toBe('current');
      await board.publish(
        {
          ...input,
          observations: {
            ...input.observations,
            observedAt: 2000,
            facts: {
              issues: [
                {
                  ...observed,
                  [change.field]: change.next,
                  projectDetails: {
                    ...requireFixture(observed.projectDetails, 'observed.projectDetails'),
                    [change.projectField]: { id: change.next, name: change.next, rank: 0 },
                  },
                },
              ],
              pullRequests: [],
            },
          },
        },
        old
      );
      const project = (await app.inject('/api/v2/board')).json<FactoryV2Snapshot>().entities.issues[
        'issue:rafaeltab/wallpaperdb/1'
      ].project;
      if (project.state !== 'known') throw new Error('Project fields unavailable');
      expect(project.value[change.projectField]?.name).toBe(change.next);
      expect((await app.inject(url)).json().attempt.applicability).toBe('stale');
      await board.publish(
        { ...input, state: { ...input.state, revision: 1 } },
        { ...old, id: '00000000-0000-4000-8000-000000000013', startedAt: 3000 }
      );
      const historical = (await app.inject(url)).json();
      expect(historical.attempt.basis).toEqual(current.attempt.basis);
      expect(historical.attempt.applicability).toBe('stale');
    } finally {
      await app.close();
      await rm(directory, { recursive: true, force: true });
    }
  }
);

it(
  'bounds outstanding commands while replaying retries and admitting work after completion',
  drivingAdapterUnitTests,
  async () => {
    const board = await liveBoard({ scopeId: 'test', initial, autoExecute: false });
    const app = factoryServer(board);
    try {
      const snapshot = (await app.inject('/api/v2/board')).json<FactoryV2Snapshot>();
      const configure = Object.values(snapshot.entities.actions).find(
        (a) => a.kind === 'configure'
      );
      if (configure?.availability.state !== 'available') throw new Error('Configure unavailable');
      const precondition = configure.availability.precondition;
      const request = (number: number) => ({
        commandId: `00000000-0000-4000-8000-${String(number).padStart(12, '0')}`,
        actionId: configure.id,
        precondition,
        kind: 'configure',
        payload: {
          paused: true,
          concurrency: { kind: 'limited', maximum: 1 },
          admissionAllowance: { kind: 'limited', maximum: 3 },
        },
      });
      for (let i = 1; i <= 64; i++)
        expect(
          (await app.inject({ method: 'POST', url: '/api/v2/commands', payload: request(i) }))
            .statusCode
        ).toBe(202);
      expect(
        (await app.inject({ method: 'POST', url: '/api/v2/commands', payload: request(65) }))
          .statusCode
      ).toBe(503);
      expect(
        (await app.inject({ method: 'POST', url: '/api/v2/commands', payload: request(1) }))
          .statusCode
      ).toBe(202);
      expect((await app.inject(`/api/v2/commands/${request(65).commandId}`)).statusCode).toBe(404);
      await board.execute();
      expect(
        (await app.inject({ method: 'POST', url: '/api/v2/commands', payload: request(65) }))
          .statusCode
      ).toBe(202);
    } finally {
      await app.close();
    }
  }
);

it(
  'preserves known historical plan threads through retained planner ownership',
  drivingAdapterUnitTests,
  async () => {
    const old: PlanningAttempt = {
      id: '00000000-0000-4000-8000-000000000021',
      revision: 1,
      startedAt: 1000,
      deadline: 5000,
      finishedAt: 2000,
      phase: 'succeeded',
    };
    const legacy = { ...old, id: '00000000-0000-4000-8000-000000000022' };
    const launch = {
      requestId: old.id,
      revision: 1,
      deadline: 5000,
      phase: 'succeeded' as const,
      run: { threadId: 'planner-old', runId: 'run-old' },
      retired: true,
    };
    const input: ScheduleSnapshot = {
      ...initial,
      threads: {
        state: 'current',
        stale: false,
        observedAt: 2000,
        facts: {
          environmentId: 'e',
          projectId: 'p',
          threads: [
            {
              threadId: 'planner-old',
              title: 'Old preview',
              createdAt: null,
              updatedAt: null,
              status: 'completed',
              branch: null,
              worktree: null,
              pullRequests: [],
            },
          ],
        },
      },
    };
    const board = await liveBoard({
      scopeId: 'test',
      initial: input,
      now: () => 3000,
      attempts: {
        pending: () => Effect.succeed(undefined),
        get: (id) => Effect.succeed(id === old.id ? old : id === legacy.id ? legacy : undefined),
        create: () => Effect.succeed(false),
        save: () => Effect.succeed(false),
      },
      planner: {
        ownership: (_reconcile, id) => Effect.succeed(id === old.id ? launch : undefined),
        propose: () => Effect.die('Historical reads must not propose work'),
      },
    });
    const app = factoryServer(board);
    try {
      await board.publish(input, { ...old, launch });
      const url = `/api/v2/plans/${encodeURIComponent(`plan:${old.id}`)}`;
      expect((await app.inject(url)).json().attempt.threadId).toBe('thread:e/planner-old');
      await board.publish(input, {
        ...old,
        id: '00000000-0000-4000-8000-000000000023',
        startedAt: 3000,
      });
      const historical = (await app.inject(url)).json();
      expect(historical.attempt.threadId).toBe('thread:e/planner-old');
      expect(historical.entities.threads['thread:e/planner-old'].metadata).toMatchObject({
        state: 'known',
        value: { title: 'Old preview' },
      });
      expect(
        (await app.inject(`/api/v2/plans/${encodeURIComponent(`plan:${legacy.id}`)}`)).json()
          .attempt.threadId
      ).toBeNull();
    } finally {
      await app.close();
    }
  }
);

it.each(['startup', 'publication'])(
  'qualifies unresolved plan context in board coverage during %s',
  drivingAdapterUnitTests,
  async (phase) => {
    const { issueObservation } = await import('./fixtures/v2.js');
    const plan: PlanningAttempt = {
      id: '00000000-0000-4000-8000-000000000024',
      revision: 1,
      startedAt: 1000,
      deadline: 5000,
      finishedAt: 2000,
      phase: 'succeeded',
      result: {
        kind: 'preview',
        selected: [{ issue: 99, reason: 'Historical selection', includeCodeFromIssues: [98] }],
        rejected: [{ issue: 100, reason: 'Not ready' }],
        input: {
          issues: [98, 99, 100].map((number) => ({
            number,
            title: `Historical ${number}`,
            blockers: [],
            parents: [],
          })),
        },
      },
    };
    const input: ScheduleSnapshot = {
      ...initial,
      observations: {
        state: 'current',
        stale: false,
        observedAt: 2000,
        facts: { issues: [], pullRequests: [] },
      },
    };
    const board = await liveBoard({
      scopeId: 'test',
      initial: input,
      initialPlan: phase === 'startup' ? plan : undefined,
    });
    const app = factoryServer(board);
    try {
      if (phase === 'publication') {
        expect(
          (await app.inject('/api/v2/board')).json<FactoryV2Snapshot>().meta.coverage.state
        ).toBe('complete');
        await board.publish(input, plan);
      }
      const snapshot = (await app.inject('/api/v2/board')).json<FactoryV2Snapshot>();
      expect(snapshot.entities.issues['issue:rafaeltab/wallpaperdb/99'].metadata.state).toBe(
        'unknown'
      );
      expect(snapshot.meta.coverage.state).toBe('partial');
      expect(snapshot.meta.coverage.unresolvedIssueIds).toHaveLength(3);
      expect(snapshot.meta.coverage.unresolvedIssueIds).toEqual(
        expect.arrayContaining([
          'issue:rafaeltab/wallpaperdb/98',
          'issue:rafaeltab/wallpaperdb/99',
          'issue:rafaeltab/wallpaperdb/100',
        ])
      );
      await board.publish(
        {
          ...input,
          observations: {
            ...input.observations,
            facts: {
              issues: [issueObservation(98), issueObservation(99), issueObservation(100)],
              pullRequests: [],
            },
          },
        },
        plan
      );
      expect(
        (await app.inject('/api/v2/board')).json<FactoryV2Snapshot>().meta.coverage
      ).toMatchObject({ state: 'complete', unresolvedIssueIds: [] });
    } finally {
      await app.close();
    }
  }
);

it(
  'reports complete coverage when only finished pull requests name an uncollected issue',
  drivingAdapterUnitTests,
  async () => {
    const { issueObservation, pullObservation } = await import('./fixtures/v2.js');
    const facts = (open: number[]) => ({
      issues: [{ ...issueObservation(10), blockers: [14] }],
      pullRequests: [
        pullObservation(20, { state: 'MERGED', linkedIssues: [11, 13] }),
        pullObservation(21, { state: 'CLOSED', linkedIssues: [12] }),
        pullObservation(22, { linkedIssues: open }),
      ],
    });
    const input = (open: number[]): ScheduleSnapshot => ({
      ...initial,
      observations: { state: 'current', stale: false, observedAt: 2000, facts: facts(open) },
    });
    const board = await liveBoard({ scopeId: 'historical-coverage', initial: input([]) });
    const app = factoryServer(board);
    const coverage = async () =>
      (await app.inject('/api/v2/board')).json<FactoryV2Snapshot>().meta.coverage;
    try {
      // The blocker of an observed issue is current context; merged and closed work is not.
      expect(await coverage()).toMatchObject({
        state: 'partial',
        unresolvedIssueIds: ['issue:rafaeltab/wallpaperdb/14'],
      });
      await board.publish(input([13]));
      expect((await coverage()).unresolvedIssueIds).toEqual(
        expect.arrayContaining(['issue:rafaeltab/wallpaperdb/13', 'issue:rafaeltab/wallpaperdb/14'])
      );
      expect((await coverage()).unresolvedIssueIds).toHaveLength(2);
    } finally {
      await app.close();
    }
  }
);

it(
  'states why a pull request the factory never verified is not ready',
  drivingAdapterUnitTests,
  async () => {
    const { pullObservation } = await import('./fixtures/v2.js');
    const board = await liveBoard({
      scopeId: 'unverified-readiness',
      initial: {
        ...initial,
        observations: {
          state: 'current',
          stale: false,
          observedAt: 2000,
          facts: {
            issues: [],
            pullRequests: [
              pullObservation(20),
              pullObservation(21, { state: 'MERGED' }),
              pullObservation(22, { state: 'CLOSED' }),
            ],
          },
        },
      },
    });
    const pulls = board.snapshot().entities.pullRequests;
    expect(
      [20, 21, 22].map((number) => pulls[`pr:rafaeltab/wallpaperdb/${number}`]?.readiness)
    ).toMatchObject([
      { state: 'not-ready', reasons: [{ code: 'unverified' }] },
      { state: 'not-ready', reasons: [{ code: 'merged' }] },
      { state: 'not-ready', reasons: [{ code: 'closed' }] },
    ]);
  }
);

it(
  'explains a pull request without a review decision from its complete reviewer list',
  drivingAdapterUnitTests,
  async () => {
    const { pullObservation } = await import('./fixtures/v2.js');
    const user = { id: 'U1', login: 'reviewer', name: null, avatarUrl: null, url: 'https://u' };
    const review = (state: 'approved' | 'changes-requested' | 'commented', head: string) => ({
      user,
      state,
      submittedAt: '2026-11-06T12:00:00Z',
      head,
    });
    const current = 'a'.repeat(40);
    const earlier = 'c'.repeat(40);
    const reviewers = [
      [],
      [review('commented', current)],
      [review('approved', earlier)],
      [review('approved', earlier), review('changes-requested', earlier)],
    ];
    const board = await liveBoard({
      scopeId: 'review-decision',
      initial: {
        ...initial,
        observations: {
          state: 'current',
          stale: false,
          observedAt: 2000,
          facts: {
            issues: [],
            pullRequests: [
              ...reviewers.map((list, index) =>
                pullObservation(30 + index, { reviewers: list, reviewersComplete: true })
              ),
              pullObservation(34, { reviewers: [], reviewersComplete: false }),
            ],
          },
        },
      },
    });
    const pulls = board.snapshot().entities.pullRequests;
    expect(
      [30, 31, 32, 33, 34].map((number) => pulls[`pr:rafaeltab/wallpaperdb/${number}`]?.reviews)
    ).toMatchObject([
      { value: { state: 'none' } },
      { value: { state: 'none' } },
      { value: { state: 'outdated' } },
      { value: { state: 'unknown' } },
      { value: { state: 'unknown' } },
    ]);
  }
);

it(
  'reports an open prerequisite without any pull request as unsatisfied',
  drivingAdapterUnitTests,
  async () => {
    const { issueObservation, pullObservation } = await import('./fixtures/v2.js');
    const board = await liveBoard({
      scopeId: 'unsatisfied-prerequisite',
      initial: {
        ...initial,
        observations: {
          state: 'current',
          stale: false,
          observedAt: 2000,
          facts: {
            issues: [
              { ...issueObservation(1), blockers: [2, 3, 4, 5] },
              issueObservation(2),
              issueObservation(3),
              { ...issueObservation(4), open: false },
            ],
            pullRequests: [pullObservation(30, { linkedIssues: [3] })],
          },
        },
      },
    });
    const relationships = board.snapshot().entities.relationships;
    const satisfaction = (blocker: number) => {
      const edge = relationships[`relationship:prerequisite/${blocker}/1`];
      return edge?.kind === 'prerequisite' ? edge.satisfaction : undefined;
    };
    expect(satisfaction(2)).toEqual({
      state: 'unsatisfied',
      reasons: [
        { code: 'no-pull-request', message: 'Prerequisite issue is open and has no pull request.' },
      ],
    });
    // A pull request, a closed prerequisite and an uncollected one still need verification.
    expect([3, 4, 5].map((blocker) => satisfaction(blocker)?.state)).toEqual([
      'unknown',
      'unknown',
      'unknown',
    ]);
  }
);

it(
  'keeps shared replay history coherent when a second producer has a stale local revision',
  drivingAdapterIntegrationTests,
  async () => {
    const { mkdtemp, rm } = await import('node:fs/promises');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const { sqliteBoard } = await import('../src/adapters/store/index.js');
    const directory = await mkdtemp(join(tmpdir(), 'v2-shared-'));
    const store = sqliteBoard(directory);
    const first = await liveBoard({ scopeId: 'test', initial, store }),
      second = await liveBoard({ scopeId: 'test', initial, store });
    const app = factoryServer(first);
    const other = factoryServer(second);
    try {
      const start = (await app.inject('/api/v2/board')).json<FactoryV2Snapshot>();
      await first.publish({ ...initial, state: { ...initial.state, revision: 0, concurrency: 2 } });
      const middle = (await app.inject('/api/v2/board')).json<FactoryV2Snapshot>();
      await second.publish({
        ...initial,
        state: { ...initial.state, revision: 1, concurrency: 3 },
      });
      const replay = (
        await other.inject(`/api/v2/board/changes?after=${encodeURIComponent(middle.cursor)}`)
      ).json();
      expect(replay.kind).not.toBe('resync-required');
      const prior = (
        await other.inject(`/api/v2/board/changes?after=${encodeURIComponent(start.cursor)}`)
      ).json();
      expect(prior.batches[0]).toMatchObject({ fromCursor: start.cursor, toCursor: middle.cursor });
    } finally {
      await Promise.all([app.close(), other.close()]);
      await rm(directory, { recursive: true, force: true });
    }
  }
);

it(
  'updates source freshness without rewriting unchanged issue and PR versions',
  drivingAdapterUnitTests,
  async () => {
    const { issueObservation, pullObservation } = await import('./fixtures/v2.js');
    const input = {
      ...initial,
      observations: {
        state: 'current' as const,
        stale: false,
        observedAt: 2000,
        facts: {
          issues: [issueObservation(1)],
          pullRequests: [pullObservation(42, { linkedIssues: [1] })],
        },
      },
    };
    const board = await liveBoard({ scopeId: 'test', initial: input });
    const app = factoryServer(board);
    try {
      const before = (await app.inject('/api/v2/board')).json<FactoryV2Snapshot>();
      await board.publish({ ...input, observations: { ...input.observations, observedAt: 3000 } });
      const after = (await app.inject('/api/v2/board')).json<FactoryV2Snapshot>();
      expect(after.entities.issues['issue:rafaeltab/wallpaperdb/1'].version).toBe(
        before.entities.issues['issue:rafaeltab/wallpaperdb/1'].version
      );
      expect(after.entities.pullRequests['pr:rafaeltab/wallpaperdb/42'].version).toBe(
        before.entities.pullRequests['pr:rafaeltab/wallpaperdb/42'].version
      );
      expect(after.entities.sources['source:github'].observedAt).toBe(new Date(3000).toISOString());
    } finally {
      await app.close();
    }
  }
);

it(
  'does not turn a retained publication assertion into readiness after current verification fails',
  drivingAdapterUnitTests,
  async () => {
    const { issueObservation, pullObservation } = await import('./fixtures/v2.js');
    const intent = {
      id: 'retained',
      issue: 1,
      issueUrl: 'https://github.com/rafaeltab/wallpaperdb/issues/1',
      base: 'b'.repeat(40),
      context: '',
      branch: 'feature',
      createdAt: 1000,
      expectedStage: 'implementation' as const,
    };
    const proof = {
      url: 'https://github.com/rafaeltab/wallpaperdb/pull/42',
      commit: 'a'.repeat(40),
      parent: 'b'.repeat(40),
      base: 'main',
    };
    const input: ScheduleSnapshot = {
      ...initial,
      state: { ...initial.state, admissions: [{ issue: 1, base: intent.base, context: '' }] },
      jobs: [
        {
          kind: 'job',
          intent,
          elapsedMs: 0,
          prerequisite: proof,
          execution: { kind: 'ambiguous' },
          delivery: {
            stage: 'ci',
            commit: proof.commit,
            ready: false,
            landed: false,
            activity: 'manual-recovery',
          },
        },
      ],
      localWork: [
        { intent, control: { revision: 0, cancelled: false, claimed: [], prerequisite: proof } },
      ],
      observations: {
        state: 'current',
        stale: false,
        observedAt: 2000,
        facts: {
          issues: [issueObservation(1)],
          pullRequests: [pullObservation(42, { linkedIssues: [1] })],
        },
      },
    };
    const board = await liveBoard({ scopeId: 'test', initial: input });
    const app = factoryServer(board);
    try {
      expect(
        (await app.inject('/api/v2/board')).json<FactoryV2Snapshot>().entities.pullRequests[
          'pr:rafaeltab/wallpaperdb/42'
        ].readiness.state
      ).not.toBe('ready');
      await board.publish({
        ...input,
        jobs: input.jobs.map((j) =>
          j.kind === 'job' && j.delivery
            ? { ...j, delivery: { ...j.delivery, ready: true, activity: undefined } }
            : j
        ),
      });
      expect(
        (await app.inject('/api/v2/board')).json<FactoryV2Snapshot>().entities.pullRequests[
          'pr:rafaeltab/wallpaperdb/42'
        ].readiness.state
      ).toBe('ready');
      expect(
        Object.values(
          (await app.inject('/api/v2/board')).json<FactoryV2Snapshot>().entities.items
        )[0].status.code
      ).toBe('ready');
    } finally {
      await app.close();
    }
  }
);

it(
  'accepts a bounded Unicode start context within the V2 body limit',
  drivingAdapterUnitTests,
  async () => {
    const { issueObservation } = await import('./fixtures/v2.js');
    const input = {
      ...initial,
      state: { ...initial.state, paused: false },
      observations: {
        state: 'current' as const,
        stale: false,
        observedAt: 2000,
        facts: { issues: [issueObservation(1)], pullRequests: [] },
      },
    };
    const board = await liveBoard({ scopeId: 'test', initial: input });
    const app = factoryServer(board);
    try {
      const snapshot = (await app.inject('/api/v2/board')).json<FactoryV2Snapshot>();
      const action = snapshot.entities.actions['action:start/issue:rafaeltab/wallpaperdb/1'];
      if (action.availability.state !== 'available') throw new Error('Start unavailable');
      const context = '界'.repeat(16000);
      expect(
        (
          await app.inject({
            method: 'POST',
            url: '/api/v2/commands',
            payload: {
              commandId: '00000000-0000-4000-8000-000000000010',
              actionId: action.id,
              precondition: action.availability.precondition,
              kind: 'start',
              payload: { context },
            },
          })
        ).statusCode
      ).toBe(202);
      await board.idle();
    } finally {
      await app.close();
    }
  }
);

it(
  'distinguishes malformed, different-scope and expired live change cursors',
  drivingAdapterUnitTests,
  async () => {
    const board = await liveBoard({ scopeId: 'test', initial });
    const other = await liveBoard({ scopeId: 'other', initial });
    const app = factoryServer(board);
    try {
      const cursor = (await app.inject('/api/v2/board')).json<FactoryV2Snapshot>().cursor;
      expect((await app.inject('/api/v2/board/changes?after=malformed')).statusCode).toBe(400);
      expect(
        (
          await app.inject(
            `/api/v2/board/changes?after=${encodeURIComponent(other.snapshot().cursor)}`
          )
        ).json()
      ).toEqual({ kind: 'resync-required', reason: 'different-scope' });
      for (let revision = 0; revision < 65; revision++)
        await board.publish({ ...initial, state: { ...initial.state, revision } });
      expect(
        (await app.inject(`/api/v2/board/changes?after=${encodeURIComponent(cursor)}`)).json()
      ).toEqual({ kind: 'resync-required', reason: 'expired' });
    } finally {
      await app.close();
      other.close();
    }
  }
);

it.each([
  {
    description: 'the exact payload',
    payload: { scope: 'other', epoch: 'fixture', revision: 0 },
    result: { kind: 'resync-required', reason: 'different-scope' },
  },
  {
    description: 'an unknown payload field',
    payload: { scope: 'other', epoch: 'fixture', revision: 0, extra: true },
    result: {
      _tag: 'BoardFailure',
      reason: 'invalid-input',
      message: 'Invalid change cursor.',
      commandId: null,
    },
  },
])(
  'classifies a canonical cursor with $description',
  capabilityTests,
  async ({ payload, result }) => {
    const board = await boardCapability({ scopeId: 'test', initial });
    const cursor = Buffer.from(JSON.stringify(payload)).toString('base64url');

    expect(board.changes(cursor)).toEqual(result);
  }
);

it(
  'does not date older rich metadata with a later legacy-only observation after rollback',
  drivingAdapterIntegrationTests,
  async () => {
    const { mkdtemp, rm } = await import('node:fs/promises');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const { eq } = await import('drizzle-orm');
    const { sqliteObservations } = await import('../src/adapters/store/index.js');
    const { stateConnection, observationRefresh } = await import('../src/platform/index.js');
    const { issueObservation } = await import('./fixtures/v2.js');
    const directory = await mkdtemp(join(tmpdir(), 'v2-legacy-observation-'));
    const store = sqliteObservations(directory);
    const facts = { issues: [issueObservation(1)], pullRequests: [] };
    await Effect.runPromise(store.refresh({ observedAt: 1000, facts }));
    const load = async () => ({
      ...initial,
      observations: {
        ...(await Effect.runPromise(store.read())),
        state: 'current' as const,
        stale: false,
      },
    });
    const board = await liveBoard({ scopeId: 'test', initial: await load() });
    const app = factoryServer(board);
    try {
      expect(
        (await app.inject('/api/v2/board')).json<FactoryV2Snapshot>().entities.issues[
          'issue:rafaeltab/wallpaperdb/1'
        ].metadata.state
      ).toBe('known');
      // A previous release updates the original observation tables, without the new rich cache.
      stateConnection(directory, (db) =>
        db
          .update(observationRefresh)
          .set({ observedAt: 2000 })
          .where(eq(observationRefresh.id, 1))
          .run()
      );
      await board.publish(await load());
      expect(
        (await app.inject('/api/v2/board')).json<FactoryV2Snapshot>().entities.issues[
          'issue:rafaeltab/wallpaperdb/1'
        ].metadata.state
      ).toBe('unknown');
      await Effect.runPromise(store.refresh({ observedAt: 3000, facts }));
      await board.publish(await load());
      expect(
        (await app.inject('/api/v2/board')).json<FactoryV2Snapshot>().entities.issues[
          'issue:rafaeltab/wallpaperdb/1'
        ].metadata.state
      ).toBe('known');
    } finally {
      await app.close();
      await rm(directory, { recursive: true, force: true });
    }
  }
);

it(
  'exposes T3 metadata with evidenced issue associations without turning independent threads into jobs',
  drivingAdapterUnitTests,
  async () => {
    const board = await liveBoard({
      scopeId: 'test',
      initial: {
        ...initial,
        threads: {
          state: 'current',
          stale: false,
          observedAt: 1000,
          browserOrigin: 'https://t3.example.invalid',
          facts: {
            environmentId: 'environment-one',
            projectId: 'project-one',
            threads: [
              {
                threadId: 'owned-thread',
                title: 'Issue 461 implementation',
                createdAt: '2026-11-09T12:00:00Z',
                updatedAt: '2026-11-09T12:05:00Z',
                status: 'completed',
                branch: null,
                worktree: null,
                pullRequests: [],
                associationState: 'evidenced',
                associations: [{ issue: 461, evidence: 'factory-binding', observedAt: 1000 }],
              },
              {
                threadId: 'independent-thread',
                title: 'Discuss issue 461',
                createdAt: null,
                updatedAt: null,
                status: 'running',
                branch: null,
                worktree: null,
                pullRequests: [],
                associationState: 'absent',
              },
              {
                threadId: 'conflicting-thread',
                title: 'Conflicting context',
                createdAt: null,
                updatedAt: null,
                status: 'completed',
                branch: null,
                worktree: null,
                pullRequests: [],
                associationState: 'conflicting',
                associations: [
                  { issue: 461, evidence: 'factory-binding', observedAt: 1000 },
                  { issue: 250, evidence: 'github-closing-reference', observedAt: 1000 },
                ],
              },
            ],
          },
        },
      },
    });
    const app = factoryServer(board);
    try {
      const response = await app.inject('/api/v2/board');
      expect(response.statusCode).toBe(200);
      const snapshot = response.json<FactoryV2Snapshot>();
      expect(snapshot.entities.threads['thread:environment-one/owned-thread']).toMatchObject({
        metadata: {
          state: 'known',
          value: {
            title: 'Issue 461 implementation',
            createdAt: '2026-11-09T12:00:00Z',
            updatedAt: '2026-11-09T12:05:00Z',
            status: 'completed',
            environmentId: 'environment-one',
            threadId: 'owned-thread',
            webUrl: 'https://t3.example.invalid/environment-one/owned-thread',
            nativeUrl: 't3code://threads/environment-one/owned-thread',
          },
        },
        association: {
          state: 'confirmed',
          issueIds: ['issue:rafaeltab/wallpaperdb/461'],
          pullRequestIds: [],
          evidence: 'factory-binding',
        },
      });
      expect(
        snapshot.entities.threads['thread:environment-one/independent-thread'].association
      ).toEqual({
        state: 'absent',
        reasons: [],
      });
      expect(
        snapshot.entities.threads['thread:environment-one/conflicting-thread'].association
      ).toEqual({
        state: 'ambiguous',
        reasons: [],
      });
      expect(snapshot.entities.issues['issue:rafaeltab/wallpaperdb/461'].metadata.state).toBe(
        'unknown'
      );
      expect(snapshot.entities.jobs).toEqual({});
      expect(snapshot.meta.factory.admission.consumed).toBe(0);
    } finally {
      await app.close();
    }
  }
);

it(
  'retains existing same-repository pulls in the order reported by a closing-reference thread',
  capabilityTests,
  async () => {
    const { pullObservation } = await import('./fixtures/v2.js');
    const pullLinks = [
      ['rafaeltab/wallpaperdb', 19],
      ['another-owner/another-repo', 20],
      ['rafaeltab/wallpaperdb', 21],
      ['rafaeltab/wallpaperdb', 18],
    ] as const;
    const association = {
      issue: 461,
      evidence: 'github-closing-reference',
      observedAt: 1000,
    } as const;
    const board = await boardCapability({
      scopeId: 'thread-pull-associations',
      initial: {
        ...initial,
        observations: {
          state: 'current',
          stale: false,
          observedAt: 1000,
          facts: {
            issues: [],
            pullRequests: [pullObservation(18), pullObservation(19), pullObservation(20)],
          },
        },
        threads: {
          state: 'current',
          stale: false,
          observedAt: 1000,
          facts: {
            environmentId: 'environment-one',
            projectId: 'project-one',
            threads: [
              {
                threadId: 'closing-thread',
                title: 'Reviewed issue 461',
                createdAt: null,
                updatedAt: null,
                status: 'completed',
                branch: null,
                worktree: null,
                associationState: 'evidenced',
                associations: [association, association],
                pullRequests: pullLinks.map(([repository, number]) => ({
                  repository,
                  number,
                  url: `https://github.com/${repository}/pull/${number}`,
                })),
              },
            ],
          },
        },
      },
    });

    expect(
      board.snapshot().entities.threads['thread:environment-one/closing-thread'].association
    ).toEqual({
      state: 'confirmed',
      issueIds: ['issue:rafaeltab/wallpaperdb/461'],
      pullRequestIds: ['pr:rafaeltab/wallpaperdb/19', 'pr:rafaeltab/wallpaperdb/18'],
      evidence: 'closing-reference',
    });
  }
);

it(
  'dates incremental issue facts independently and exposes retained item failures without declaring the collection fresh',
  drivingAdapterUnitTests,
  async () => {
    const { issueObservation } = await import('./fixtures/v2.js');
    const input: ScheduleSnapshot = {
      ...initial,
      observations: {
        state: 'error',
        stale: false,
        error: 'collection-incomplete',
        facts: { issues: [issueObservation(577)], pullRequests: [] },
        items: {
          'issue:577': {
            generation: 2,
            sequence: 1,
            attemptedAt: 3000,
            observedAt: 2000,
            failedAt: 3000,
            error: 'github-observations',
          },
        },
      },
    };
    const board = await liveBoard({ scopeId: 'incremental-item', initial: input });
    const app = factoryServer(board);
    try {
      const response = await app.inject('/api/v2/board');
      const snapshot = response.json<FactoryV2Snapshot>();
      expect(snapshot.entities.issues['issue:rafaeltab/wallpaperdb/577']).toMatchObject({
        metadata: { state: 'known', observedAt: '1970-01-01T00:00:02.000Z' },
        observation: { observedAt: 2000, failedAt: 3000, error: 'github-observations' },
      });
      expect(snapshot.entities.sources['source:github'].observedAt).toBeNull();
      expect(
        (
          await app.inject({
            url: '/api/v2/board',
            headers: { 'if-none-match': response.headers.etag },
          })
        ).statusCode
      ).toBe(304);
    } finally {
      await app.close();
    }
  }
);

it.each([
  { eligible: [], state: 'unknown' },
  { eligible: ['skipped'], state: 'unknown' },
  { eligible: ['passed'], state: 'passed' },
  { eligible: ['passed', 'failed'], state: 'failed' },
  { eligible: ['passed', 'queued'], state: 'pending' },
] as const)(
  'projects current-head CI from $eligible alongside an ignored failure',
  drivingAdapterUnitTests,
  async ({ eligible, state }) => {
    const { pullObservation } = await import('./fixtures/v2.js');
    const check = (
      name: string,
      result: 'passed' | 'failed' | 'queued' | 'skipped',
      head = 'a'.repeat(40)
    ) => ({
      id: name,
      name,
      state: result,
      head,
      url: null,
      startedAt: null,
      completedAt: null,
    });
    const pr = pullObservation(42, {
      ci: 'FAILURE',
      checkRuns: [
        check('Report diagnostics', 'failed'),
        check('Earlier head', 'failed', 'b'.repeat(40)),
        ...eligible.map((result, index) => check(`Report Diagnostics ${index}`, result)),
      ],
    });
    const board = await liveBoard({
      scopeId: 'filtered-checks',
      initial: {
        ...initial,
        state: { ...initial.state, ignoredCiChecks: ['Report diagnostics'] },
        observations: {
          state: 'current',
          stale: false,
          observedAt: 2000,
          facts: { issues: [], pullRequests: [pr] },
        },
      },
    });
    const app = factoryServer(board);
    try {
      const snapshot = (await app.inject('/api/v2/board')).json<FactoryV2Snapshot>();
      expect(snapshot.entities.pullRequests['pr:rafaeltab/wallpaperdb/42'].checks).toMatchObject({
        state: 'known',
        value: {
          state,
          groups: expect.arrayContaining([
            expect.objectContaining({ name: 'Report diagnostics', state: 'failed' }),
          ]),
        },
      });
      const item = snapshot.entities.items['item:pr:rafaeltab/wallpaperdb/42'];
      const detail = await app.inject({
        url: `/api/v2/items/${encodeURIComponent(item.id)}`,
        headers: { 'if-match': `"${item.version}"` },
      });
      expect(detail.statusCode).toBe(200);
      expect(detail.json().checkRuns).toMatchObject({
        state: 'known',
        value: expect.arrayContaining([
          expect.objectContaining({ name: 'Report diagnostics', state: 'failed' }),
        ]),
      });
    } finally {
      await app.close();
    }
  }
);

it.each([
  { runs: ['passed', 'unknown'], state: 'unknown' },
  { runs: ['passed', 'running', 'failed'], state: 'failed' },
] as const)(
  'reports $state for mixed current-head checks $runs',
  drivingAdapterUnitTests,
  async ({ runs, state }) => {
    const { pullObservation } = await import('./fixtures/v2.js');
    const head = 'a'.repeat(40);
    const pull = pullObservation(42, {
      head,
      evidenceHead: head,
      checkRuns: runs.map((result) => ({
        id: result,
        name: result,
        state: result,
        head,
        url: null,
        startedAt: null,
        completedAt: null,
      })),
    });
    const board = await liveBoard({
      scopeId: 'mixed-check-results',
      initial: {
        ...initial,
        observations: {
          state: 'current',
          stale: false,
          observedAt: 2000,
          facts: { issues: [], pullRequests: [pull] },
        },
      },
    });
    try {
      expect(
        board.snapshot().entities.pullRequests['pr:rafaeltab/wallpaperdb/42'].checks
      ).toMatchObject({ state: 'known', value: { state } });
    } finally {
      board.close();
    }
  }
);

it(
  'projects dated PR review evidence even when metadata and check runs are missing',
  drivingAdapterUnitTests,
  async () => {
    const { pullObservation } = await import('./fixtures/v2.js');
    const reviewedHead = 'c'.repeat(40);
    const submittedAt = '2026-11-06T11:00:00Z';
    const pull = pullObservation(42, {
      title: undefined,
      checkRuns: undefined,
      review: 'APPROVED',
      reviewersComplete: true,
      reviewers: [
        {
          user: {
            id: 'U1',
            login: 'reviewer',
            name: null,
            avatarUrl: null,
            url: 'https://github.com/reviewer',
          },
          state: 'approved',
          submittedAt,
          head: reviewedHead,
        },
      ],
    });
    const board = await liveBoard({
      scopeId: 'partial-pull-observation',
      initial: {
        ...initial,
        observations: {
          state: 'current',
          stale: false,
          observedAt: 2000,
          facts: { issues: [], pullRequests: [pull] },
        },
      },
    });
    try {
      const { pullRequests, users } = board.snapshot().entities;
      expect(pullRequests['pr:rafaeltab/wallpaperdb/42']).toMatchObject({
        metadata: {
          state: 'unknown',
          sourceId: 'source:github',
          reason: 'Refresh rich PR metadata.',
        },
        checks: {
          state: 'unknown',
          sourceId: 'source:github',
          reason: 'Individual checks not observed.',
        },
        reviews: {
          state: 'known',
          sourceId: 'source:github',
          observedAt: '1970-01-01T00:00:02.000Z',
          value: {
            comparison: { headOid: pull.evidenceHead, baseOid: null, baseRef: null },
            state: 'approved',
            complete: true,
            reviewers: [
              { userId: 'user:U1', state: 'approved', submittedAt, reviewedHeadOid: reviewedHead },
            ],
          },
        },
      });
      expect(users['user:U1']).toMatchObject({ login: 'reviewer' });
    } finally {
      board.close();
    }
  }
);

it.each([
  { itemAt: 2000, collectionAt: undefined },
  { itemAt: 2000, collectionAt: 1000 },
  { itemAt: undefined, collectionAt: 2000 },
])(
  'dates PR check summaries and details from the same item evidence: $itemAt/$collectionAt',
  drivingAdapterUnitTests,
  async ({ itemAt, collectionAt }) => {
    const { pullObservation } = await import('./fixtures/v2.js');
    const input: ScheduleSnapshot = {
      ...initial,
      observations: {
        state: 'error',
        stale: false,
        error: 'other-item-offline',
        observedAt: collectionAt,
        facts: {
          issues: [],
          pullRequests: [
            pullObservation(42, {
              checkRuns: [
                {
                  id: 'C1',
                  name: 'build',
                  state: 'passed',
                  requirement: 'required',
                  head: 'a'.repeat(40),
                  url: null,
                  startedAt: null,
                  completedAt: null,
                },
              ],
            }),
          ],
        },
        items:
          itemAt === undefined
            ? {}
            : {
                'pull:42': {
                  generation: 1,
                  sequence: 2,
                  attemptedAt: 3000,
                  observedAt: itemAt,
                  failedAt: 3000,
                  error: 'github-observations',
                },
              },
      },
    };
    const board = await liveBoard({ scopeId: 'pr-check-details', initial: input });
    const app = factoryServer(board);
    try {
      const snapshot = (await app.inject('/api/v2/board')).json<FactoryV2Snapshot>();
      const card = snapshot.entities.items['item:pr:rafaeltab/wallpaperdb/42'];
      expect(snapshot.entities.pullRequests['pr:rafaeltab/wallpaperdb/42'].checks).toMatchObject({
        state: 'known',
        observedAt: '1970-01-01T00:00:02.000Z',
      });
      const detail = await app.inject({
        url: `/api/v2/items/${encodeURIComponent(card.id)}`,
        headers: { 'if-match': `"${card.version}"` },
      });
      expect(detail.statusCode).toBe(200);
      expect(detail.json()).toMatchObject({
        checkRuns: {
          state: 'known',
          observedAt: '1970-01-01T00:00:02.000Z',
          value: [{ id: 'C1', name: 'build', state: 'passed' }],
        },
      });
    } finally {
      await app.close();
    }
  }
);

it(
  'exposes job freshness and retained failures on jobs without a PR relationship',
  drivingAdapterUnitTests,
  async () => {
    const { parkedSnapshot, pullObservation } = await import('./fixtures/v2.js');
    const input = parkedSnapshot(pullObservation(42), false);
    input.observations.items = {
      'job:parked-owner': {
        generation: 1,
        sequence: 1,
        attemptedAt: 3000,
        observedAt: 2000,
        failedAt: 3000,
        error: 't3-offline',
      },
    };
    const board = await liveBoard({ scopeId: 'job-freshness', initial: input });
    const app = factoryServer(board);
    try {
      const snapshot = (await app.inject('/api/v2/board')).json<FactoryV2Snapshot>();
      expect(snapshot.entities.jobs['job:rafaeltab/wallpaperdb/1']).toMatchObject({
        observation: { attemptedAt: 3000, observedAt: 2000, failedAt: 3000, error: 't3-offline' },
      });
    } finally {
      await app.close();
    }
  }
);

it.each([
  { itemAt: 2000, collectionAt: undefined, expected: '1970-01-01T00:00:02.000Z' },
  { itemAt: 2000, collectionAt: 1000, expected: '1970-01-01T00:00:02.000Z' },
  { itemAt: undefined, collectionAt: 1000, expected: '1970-01-01T00:00:01.000Z' },
])(
  'dates relationship evidence from its owning issue with collection fallback: $itemAt/$collectionAt',
  drivingAdapterUnitTests,
  async ({ itemAt, collectionAt, expected }) => {
    const { issueObservation } = await import('./fixtures/v2.js');
    const input: ScheduleSnapshot = {
      ...initial,
      observations: {
        state: 'error',
        stale: false,
        error: 'other-item-offline',
        observedAt: collectionAt,
        facts: {
          issues: [
            issueObservation(1, {
              parents: [2],
              nativeParent: 2,
              blockers: [3],
              nativeBlockers: [3],
            }),
          ],
          pullRequests: [],
        },
        items:
          itemAt === undefined
            ? {}
            : {
                'issue:1': { generation: 1, sequence: 1, attemptedAt: itemAt, observedAt: itemAt },
              },
      },
    };
    const board = await liveBoard({ scopeId: 'issue-relationship-dates', initial: input });
    const app = factoryServer(board);
    try {
      const snapshot = (await app.inject('/api/v2/board')).json<FactoryV2Snapshot>();
      expect(snapshot.entities.relationships['relationship:parent/2/1']).toMatchObject({
        evidence: { state: 'known', value: 'github-native', observedAt: expected },
      });
      expect(snapshot.entities.relationships['relationship:prerequisite/3/1']).toMatchObject({
        evidence: { state: 'known', value: 'github-native', observedAt: expected },
        satisfaction: { state: 'unknown' },
      });
    } finally {
      await app.close();
    }
  }
);

it(
  'reports complete implementation coverage for known unfinished work',
  drivingAdapterUnitTests,
  async () => {
    const { stoppedImplementationSnapshot } = await import('./fixtures/v2.js');
    const source = stoppedImplementationSnapshot();
    const owner = source.jobs[0];
    if (owner.kind !== 'job' || owner.execution.kind !== 'found') throw new Error('Missing owner');
    const board = await liveBoard({
      scopeId: 'implementation-coverage',
      initial: {
        ...source,
        coordinationIdle: true,
        jobs: [
          {
            ...owner,
            retry: undefined,
            execution: { ...owner.execution, status: 'running' },
            delivery: {
              stage: 'implementation',
              commit: owner.intent.base,
              ready: false,
              landed: false,
              active: true,
            },
          },
        ],
      },
    });
    try {
      expect(board.snapshot().meta.activity).toMatchObject({
        uncertainty: [],
        items: [expect.objectContaining({ category: 'implementing', issue: 1 })],
      });
      expect(board.snapshot().meta.activity?.coverage).toContainEqual({
        category: 'implementing',
        state: 'complete',
        reason: null,
      });
    } finally {
      board.close();
    }
  }
);

it.each(['found', 'unverified'] as const)(
  'keeps completed manual recovery observable without claiming incomplete instrumentation: %s',
  drivingAdapterUnitTests,
  async (kind) => {
    const { stoppedImplementationSnapshot } = await import('./fixtures/v2.js');
    const source = stoppedImplementationSnapshot();
    const owner = source.jobs[0];
    if (owner.kind !== 'job' || owner.execution.kind !== 'found' || !owner.delivery)
      throw new Error('Missing owner');
    const board = await liveBoard({
      scopeId: `manual-coverage-${kind}`,
      initial: {
        ...source,
        coordinationIdle: true,
        planningActivity: {},
        planningDiscovery: { current: [], outcome: 'unknown' },
        planningVerification: null,
        jobs: [
          {
            ...owner,
            execution: { ...owner.execution, kind },
            delivery: { ...owner.delivery, stage: 'review' },
          },
        ],
      },
    });
    const app = factoryServer(board);
    try {
      const activity = (await app.inject('/api/v2/board')).json<FactoryV2Snapshot>().meta.activity;
      expect(activity?.items).toEqual([]);
      expect(activity?.uncertainty).toEqual([]);
      expect(activity?.unresolved).toEqual([1]);
      expect(activity?.coverage.every((entry) => entry.state === 'complete')).toBe(true);
    } finally {
      await app.close();
      board.close();
    }
  }
);

it.each(['answer', 'ci', 'restack', 'queued-restack', 'resume'] as const)(
  'keeps known managed %s lifecycles covered',
  drivingAdapterUnitTests,
  async (scenario) => {
    const { parkedSnapshot, pullObservation } = await import('./fixtures/v2.js');
    const input = parkedSnapshot(pullObservation(2), true);
    const owner = input.jobs[0];
    if (owner.kind !== 'job' || owner.execution.kind !== 'found' || !owner.delivery)
      throw new Error('Missing owner');
    let current: ScheduleSnapshot = { ...input, coordinationIdle: true };
    if (scenario === 'ci') {
      current.localWork = [];
      current = {
        ...current,
        jobs: [
          {
            ...owner,
            execution: { ...owner.execution, status: 'completed' },
            delivery: {
              ...owner.delivery,
              question: undefined,
              stage: 'ci',
              activity: 'waiting-for-ci',
              commit: 'a'.repeat(40),
            },
          },
        ],
      };
    } else if (scenario === 'restack' || scenario === 'queued-restack') {
      current = { ...current, state: { ...current.state, admissions: [], recovering: [1] } };
      current = { ...current, jobs: [] };
      current.localWork = [];
      current.restackActivities = [
        {
          issue: 1,
          pr: 'https://github.com/rafaeltab/wallpaperdb/pull/2',
          progress: 'Known restack',
          phase: scenario === 'restack' ? 'resolving' : 'waiting-capacity',
          active: scenario === 'restack',
        },
      ];
    } else if (scenario === 'resume') {
      current = { ...current, state: { ...current.state, resuming: [{ issue: 1, index: 0 }] } };
      current.reconciliation = [
        { id: 'resume:1', issue: 1, stage: 'implementation', startedAt: 1000 },
      ];
    }
    const board = await liveBoard({ scopeId: `known-${scenario}-coverage`, initial: current });
    try {
      expect(board.snapshot().meta.activity?.uncertainty).toEqual([]);
      expect(board.snapshot().meta.activity?.coverage).toContainEqual({
        category: 'implementing',
        state: 'complete',
        reason: null,
      });
    } finally {
      board.close();
    }
  }
);

it.each([
  'absent',
  'ambiguous',
  'failed-observation',
  'missing-delivery',
  'unknown-status',
] as const)(
  'retains incomplete coverage for missing lifecycle evidence: %s',
  drivingAdapterUnitTests,
  async (scenario) => {
    const { stoppedImplementationSnapshot } = await import('./fixtures/v2.js');
    const input = stoppedImplementationSnapshot();
    const owner = input.jobs[0];
    if (owner.kind !== 'job' || owner.execution.kind !== 'found') throw new Error('Missing owner');
    let current: ScheduleSnapshot = { ...input, coordinationIdle: true };
    if (scenario === 'failed-observation')
      current.observations = {
        ...current.observations,
        items: {
          [`job:${owner.intent.id}`]: {
            generation: 1,
            sequence: 1,
            attemptedAt: 3000,
            observedAt: 2000,
            failedAt: 3000,
          },
        },
      };
    else
      current = {
        ...current,
        jobs: [
          {
            ...owner,
            delivery: scenario === 'missing-delivery' ? undefined : owner.delivery,
            execution:
              scenario === 'absent' || scenario === 'ambiguous'
                ? { kind: scenario }
                : { ...owner.execution, status: 'unknown' },
          },
        ],
      };
    const board = await liveBoard({ scopeId: `unknown-${scenario}-coverage`, initial: current });
    try {
      expect(board.snapshot().meta.activity?.uncertainty).toContain(
        'Managed execution or wait coverage is incomplete.'
      );
      expect(board.snapshot().meta.activity?.coverage).toContainEqual({
        category: 'implementing',
        state: 'unknown',
        reason: 'Managed lifecycle observations are missing or incomplete.',
      });
    } finally {
      board.close();
    }
  }
);

it(
  'reports routine refresh facts without selecting a summary or confusing missing coverage with inactivity',
  drivingAdapterUnitTests,
  async () => {
    const input: ScheduleSnapshot = { ...initial, coordinationIdle: true };
    const board = await liveBoard({ scopeId: 'activity', initial: input });
    expect(board.snapshot().meta.activity).toMatchObject({ items: [], uncertainty: [] });
    await board.publish({
      ...input,
      observations: { state: 'loading', stale: false, startedAt: 2000, refreshActive: true },
    });
    expect(board.snapshot().meta.activity).toMatchObject({
      items: [
        {
          id: 'github-refresh:2000',
          category: 'refreshing-github',
          lifecycle: 'current',
          startedAt: '1970-01-01T00:00:02.000Z',
        },
      ],
      admissionReasons: expect.arrayContaining([
        { code: 'paused', message: 'Admissions paused' },
        { code: 'planner-not-assessed', message: 'Planner has not assessed the current issues' },
      ]),
    });
    await board.publish({ ...input, coordinationIdle: false });
    expect(board.snapshot().meta.activity).toMatchObject({ coordinating: true, uncertainty: [] });
    await board.publish({ ...input, coordinationIdle: undefined });
    expect(board.snapshot().meta.activity).toMatchObject({
      coordinating: false,
      uncertainty: ['Coordination activity coverage is incomplete.'],
    });
    expect(board.snapshot().meta.activity).not.toHaveProperty('summary');
    board.close();
  }
);

it(
  'removes completed or failed refreshes and reports all independent admission restrictions',
  drivingAdapterUnitTests,
  async () => {
    const input: ScheduleSnapshot = {
      ...initial,
      coordinationIdle: true,
      state: { ...initial.state, concurrency: 0, allowance: 0 },
      observations: {
        state: 'current',
        stale: false,
        startedAt: 1000,
        observedAt: 1000,
        facts: { issues: [], pullRequests: [] },
      },
    };
    const board = await liveBoard({ scopeId: 'activity-reasons', initial: input });
    expect(board.snapshot().meta.activity?.items).toEqual([]);
    expect(board.snapshot().meta.activity?.admissionReasons.map((r) => r.code)).toEqual([
      'paused',
      'concurrency-full',
      'allowance-exhausted',
      'no-ready-matches',
      'planner-not-assessed',
    ]);
    await board.publish({ ...input, observations: { ...input.observations, stale: true } });
    expect(
      board.snapshot().meta.activity?.admissionReasons.some((r) => r.code === 'no-ready-matches')
    ).toBe(false);
    await board.publish({
      ...input,
      observations: {
        ...input.observations,
        startedAt: 2000,
        failedAt: 2100,
        state: 'error',
        error: 'offline',
      },
    });
    expect(board.snapshot().meta.activity?.items).toEqual([]);
    board.close();
  }
);

it(
  'reports independent current T3 refreshes and removes finished attempts without hiding provider failure',
  drivingAdapterUnitTests,
  async () => {
    const input: ScheduleSnapshot = {
      ...initial,
      coordinationIdle: true,
      threads: { state: 'loading', stale: false, startedAt: 3000, refreshActive: true },
      observations: { state: 'loading', stale: false, startedAt: 2000, refreshActive: true },
    };
    const board = await liveBoard({ scopeId: 'activity-t3', initial: input });
    try {
      expect(board.snapshot().meta.activity?.items).toMatchObject([
        { category: 'refreshing-github', startedAt: '1970-01-01T00:00:02.000Z' },
        {
          id: 't3-refresh:3000',
          category: 'refreshing-t3',
          lifecycle: 'current',
          startedAt: '1970-01-01T00:00:03.000Z',
          issue: null,
          pullRequest: null,
        },
      ]);
      expect(
        board.snapshot().meta.activity?.coverage.find((c) => c.category === 'refreshing-t3')?.state
      ).toBe('complete');
      expect(board.snapshot().meta.activity?.uncertainty).toEqual([]);
      for (const state of ['current', 'error'] as const) {
        await board.publish({
          ...input,
          threads: {
            state,
            stale: state === 'error',
            startedAt: 3000,
            observedAt: 3000,
            failedAt: state === 'error' ? 3000 : undefined,
            error: state === 'error' ? 't3-metadata' : undefined,
            refreshActive: false,
          },
        });
        expect(board.snapshot().meta.activity?.items.map((i) => i.category)).toEqual([
          'refreshing-github',
        ]);
        expect(board.snapshot().entities.sources['source:t3'].refresh).toBe(
          state === 'error' ? 'failed' : 'idle'
        );
      }
      await board.publish({
        ...input,
        threads: {
          state: 'loading',
          stale: false,
          refreshActive: true,
          startedAt: 3000,
          observedAt: 3000,
        },
      });
      expect(board.snapshot().entities.sources['source:t3'].refresh).toBe('refreshing');
      // Historical interrupted refresh timestamps do not establish an owned live operation.
      await board.publish({
        ...input,
        threads: {
          state: 'stale',
          stale: true,
          startedAt: 4000,
          observedAt: 3000,
          refreshActive: false,
        },
      });
      expect(board.snapshot().meta.activity?.items.map((i) => i.category)).toEqual([
        'refreshing-github',
      ]);
      expect(board.snapshot().entities.sources['source:t3'].refresh).toBe('idle');
    } finally {
      board.close();
    }
  }
);

it(
  'translates complete activity facts through the sole board endpoint without external work',
  drivingAdapterUnitTests,
  async () => {
    const input: ScheduleSnapshot = {
      ...initial,
      coordinationIdle: true,
      planningVerification: { startedAt: 1500 },
      observations: { state: 'loading', stale: false, refreshActive: true, startedAt: 2000 },
    };
    const board = await liveBoard({
      scopeId: 'activity-http',
      initial: {
        ...input,
        threads: { state: 'loading', stale: false, startedAt: 3000, refreshActive: true },
      },
    });
    const app = factoryServer(board);
    try {
      const response = await app.inject('/api/v2/board');
      expect(response.statusCode).toBe(200);
      const activity = response.json<FactoryV2Snapshot>().meta.activity;
      expect(activity).toMatchObject({
        observedAt: '1970-01-01T00:00:01.000Z',
        items: [
          {
            category: 'checking-plan-freshness',
            lifecycle: 'current',
            startedAt: '1970-01-01T00:00:01.500Z',
            issue: null,
            pullRequest: null,
            reason: 'Verifying selected prerequisites using the collected planning snapshot',
          },
          {
            category: 'refreshing-github',
            startedAt: '1970-01-01T00:00:02.000Z',
            issue: null,
            pullRequest: null,
            reason: 'Reading repository and managed PR metadata',
          },
          {
            category: 'refreshing-t3',
            lifecycle: 'current',
            startedAt: '1970-01-01T00:00:03.000Z',
            issue: null,
            pullRequest: null,
            reason: 'Reading routine T3 thread metadata',
          },
        ],
      });
      expect(activity?.coverage).toHaveLength(12);
      expect(activity).not.toHaveProperty('status');
      expect((await app.inject('/api/v2/board')).json().meta.activity).toEqual(activity);
      await board.publish({ ...input, planningVerification: null, coordinationIdle: false });
      const finished = (await app.inject('/api/v2/board')).json<FactoryV2Snapshot>().meta.activity;
      expect(finished?.items.map((item) => item.category)).toEqual(['refreshing-github']);
      expect(finished?.coverage).toContainEqual({
        category: 'checking-plan-freshness',
        state: 'complete',
        reason: null,
      });
      expect(finished?.admissionReasons.map((reason) => reason.code)).not.toContain(
        'no-eligible-work'
      );
    } finally {
      board.close();
      await app.close();
    }
  }
);

it(
  'does not mistake retained completed jobs or unmanaged CI for current responsibility',
  drivingAdapterUnitTests,
  async () => {
    const { parkedSnapshot, pullObservation } = await import('./fixtures/v2.js');
    const retained = parkedSnapshot(pullObservation(2, { ci: 'PENDING' }), true);
    const current = retained.jobs[0];
    if (current.kind !== 'job' || !current.delivery || current.execution.kind !== 'found')
      throw new Error('Expected retained job');
    const input: ScheduleSnapshot = {
      ...retained,
      coordinationIdle: true,
      jobs: [
        {
          ...current,
          execution: { ...current.execution, status: 'completed' },
          delivery: { ...current.delivery, ready: true },
        },
      ],
    };
    const board = await liveBoard({ scopeId: 'activity-retained', initial: input });
    expect(board.snapshot().meta.activity).toMatchObject({ items: [], uncertainty: [] });
    const retiredExecution = { threadId: current.execution.threadId, status: 'completed' };
    await board.publish({
      ...input,
      jobs: [
        {
          ...current,
          execution: { kind: 'unverified', ...retiredExecution },
          delivery: { ...current.delivery, ready: false, landed: true, active: false },
        },
      ],
      localWork: input.localWork.map((work) => ({
        ...work,
        control: {
          ...work.control,
          retirement: {
            publication: {
              url: 'https://github.com/rafaeltab/wallpaperdb/pull/2',
              commit: 'a'.repeat(40),
            },
            execution: retiredExecution,
          },
        },
      })),
    });
    expect(board.snapshot().meta.activity).toMatchObject({ items: [], uncertainty: [] });
    await board.publish({ ...input, jobs: [] });
    expect(board.snapshot().meta.activity?.uncertainty).toContain(
      'Managed execution or wait coverage is incomplete.'
    );
    board.close();
  }
);

it(
  'keeps pending planning coverage unknown and uses only a current completed planner assessment',
  drivingAdapterUnitTests,
  async () => {
    const input: ScheduleSnapshot = { ...initial, coordinationIdle: true };
    const id = '00000000-0000-4000-8000-000000000718';
    const attempt: PlanningAttempt = {
      id,
      revision: 0,
      startedAt: 1000,
      deadline: 10000,
      phase: 'discovery',
    };
    const board = await liveBoard({
      scopeId: 'activity-planner',
      initial: input,
      initialPlan: attempt,
      commands: {
        execute: () =>
          Effect.succeed({ state: 'succeeded', result: { planId: `plan:${id}` }, reasons: [] }),
      },
    });
    expect(
      board.snapshot().meta.activity?.coverage.find((c) => c.category === 'planning')?.state
    ).toBe('unknown');
    await board.publish(input, { ...attempt, phase: 'failed', finishedAt: 1500 });
    const action = Object.values(board.snapshot().entities.actions).find(
      (a) => a.kind === 'preview-plan'
    );
    if (action?.availability.state !== 'available') throw new Error('Expected preview action');
    await board.submit({
      commandId: '10000000-0000-4000-8000-000000000718',
      actionId: action.id,
      precondition: action.availability.precondition,
      kind: 'preview-plan',
      payload: {},
    });
    await board.idle();
    const complete: PlanningAttempt = {
      ...attempt,
      phase: 'succeeded',
      finishedAt: 2000,
      result: {
        kind: 'preview',
        selected: [],
        rejected: [],
        input: { issues: [] },
      },
    };
    const assessed: ScheduleSnapshot = {
      ...input,
      planningActivity: { assessment: { outcome: 'no-eligible', startedAt: 500, observedAt: 900 } },
    };
    await board.publish(assessed, complete);
    expect(board.snapshot().meta.activity?.admissionReasons).toContainEqual({
      code: 'planner-no-eligible',
      message: 'No eligible issues found by planner',
    });
    expect(
      board
        .snapshot()
        .meta.activity?.admissionReasons.some((r) => r.code === 'planner-not-assessed')
    ).toBe(false);
    await board.publish(
      { ...assessed, observations: { ...input.observations, observedAt: 1500 } },
      complete
    );
    expect(board.snapshot().meta.activity?.admissionReasons).toContainEqual({
      code: 'planner-not-assessed',
      message: 'Planner has not assessed the current issues',
    });
    board.close();
  }
);

it.each([
  ['implementation', undefined],
  ['implementation', 'resume-pending'],
  ['implementation', 'continuation-pending'],
  ['ci', 'repairing'],
  ['babysitting', 'repairing'],
  ['babysitting', 'continuation-pending'],
  ['babysitting', 'resume-pending'],
] as const)(
  'reports current implementation responsibility for %s/%s',
  drivingAdapterUnitTests,
  async (stage, activity) => {
    const { stoppedImplementationSnapshot } = await import('./fixtures/v2.js');
    const input = { ...stoppedImplementationSnapshot(2) };
    const source = input.jobs[0];
    if (source.kind !== 'job' || source.execution.kind !== 'found') throw new Error('Missing job');
    input.jobs = [
      {
        ...source,
        retry: undefined,
        execution: {
          ...source.execution,
          status: 'running',
          run: { id: 'current', ordinal: 3, startedAt: 2500 },
        },
        delivery: {
          stage,
          activity,
          active: true,
          commit: source.intent.base,
          ready: false,
          landed: false,
        },
      },
    ];
    const board = await liveBoard({ scopeId: 'implementation-activity', initial: input });
    try {
      expect(board.snapshot().meta.activity?.items).toContainEqual({
        id: 'implementation:parked-owner:current',
        category: 'implementing',
        lifecycle: 'current',
        issue: 1,
        pullRequest: null,
        startedAt: '1970-01-01T00:00:02.500Z',
        reason:
          stage === 'implementation' ? 'Implementing admitted issue' : 'Repairing managed code',
      });
      await board.publish({
        ...input,
        jobs: [{ ...source, execution: { ...source.execution, status: 'completed' } }],
      });
      expect(board.snapshot().meta.activity?.items).toEqual([]);
    } finally {
      board.close();
    }
  }
);

it.each([
  'completed',
  'idle',
  'cancelled',
  'failed',
  'interrupted',
  'rolled_back',
  'waiting',
  'waiting-for-input',
])(
  'never infers implementation from a retained stage on %s execution',
  drivingAdapterUnitTests,
  async (status) => {
    const { stoppedImplementationSnapshot } = await import('./fixtures/v2.js');
    const input = { ...stoppedImplementationSnapshot() };
    const source = input.jobs[0];
    if (source.kind !== 'job' || source.execution.kind !== 'found') throw new Error('Missing job');
    input.jobs = [
      {
        ...source,
        execution: { ...source.execution, status },
        delivery: {
          stage: 'implementation',
          commit: source.intent.base,
          ready: false,
          landed: false,
        },
      },
    ];
    const board = await liveBoard({ scopeId: 'stopped-implementation', initial: input });
    expect(board.snapshot().meta.activity?.items).toEqual([]);
    board.close();
  }
);

it.each([
  'cancelled',
  'released',
  'parked',
  'capacity',
  'uncertain',
  'unverified',
  'failed-observation',
] as const)(
  'does not count %s ownership as current implementation',
  drivingAdapterUnitTests,
  async (condition) => {
    const { stoppedImplementationSnapshot } = await import('./fixtures/v2.js');
    const input = { ...stoppedImplementationSnapshot() };
    const source = input.jobs[0];
    if (source.kind !== 'job' || source.execution.kind !== 'found') throw new Error('Missing job');
    input.jobs = [
      {
        ...source,
        execution:
          condition === 'uncertain'
            ? { kind: 'ambiguous' }
            : condition === 'unverified'
              ? { kind: 'unverified', threadId: 'owner', status: 'running' }
              : { ...source.execution, status: 'running' },
        delivery: {
          stage: 'implementation',
          active: !(condition === 'parked' || condition === 'capacity'),
          activity:
            condition === 'parked'
              ? 'awaiting-answer'
              : condition === 'capacity'
                ? 'continuation-pending'
                : undefined,
          commit: source.intent.base,
          ready: false,
          landed: false,
        },
      },
    ];
    input.localWork = input.localWork.map((work) => ({
      ...work,
      control: {
        ...work.control,
        cancelled: condition === 'cancelled',
        released: condition === 'released',
      },
    }));
    if (condition === 'failed-observation')
      input.observations = {
        ...input.observations,
        items: {
          [`job:${source.intent.id}`]: {
            generation: 1,
            sequence: 1,
            attemptedAt: 3000,
            observedAt: 2000,
            failedAt: 3000,
            error: 'offline',
          },
        },
      };
    const board = await liveBoard({ scopeId: 'excluded-implementation', initial: input });
    expect(board.snapshot().meta.activity?.items).toEqual([]);
    board.close();
  }
);

it.each([
  ['running', true, 1],
  ['running', false, 0],
  ['completed', true, 0],
  ['waiting-for-input', true, 0],
] as const)(
  'reports a babysitting continuation only with current executing responsibility: %s/%s',
  drivingAdapterUnitTests,
  async (status, active, count) => {
    const { stoppedImplementationSnapshot } = await import('./fixtures/v2.js');
    const input = { ...stoppedImplementationSnapshot() };
    const source = input.jobs[0];
    if (source.kind !== 'job' || source.execution.kind !== 'found') throw new Error('Missing job');
    input.jobs = [
      {
        ...source,
        execution: { ...source.execution, status },
        delivery: {
          stage: 'babysitting',
          activity: 'continuation-pending',
          active,
          commit: source.intent.base,
          ready: false,
          landed: false,
        },
      },
    ];
    const board = await liveBoard({ scopeId: 'repair-continuation', initial: input });
    expect(board.snapshot().meta.activity?.items).toHaveLength(count);
    board.close();
  }
);

it(
  'translates a current implementing item through the existing board endpoint',
  drivingAdapterUnitTests,
  async () => {
    const { stoppedImplementationSnapshot } = await import('./fixtures/v2.js');
    const input = { ...stoppedImplementationSnapshot() };
    const source = input.jobs[0];
    if (source.kind !== 'job' || source.execution.kind !== 'found') throw new Error('Missing job');
    input.jobs = [
      {
        ...source,
        execution: {
          ...source.execution,
          status: 'running',
          run: { id: 'http-run', ordinal: 2, startedAt: 2500 },
        },
        delivery: {
          stage: 'implementation',
          active: true,
          commit: source.intent.base,
          ready: false,
          landed: false,
        },
      },
    ];
    const board = await liveBoard({ scopeId: 'implementation-http', initial: input });
    const app = factoryServer(board);
    try {
      const response = await app.inject('/api/v2/board');
      expect(response.statusCode).toBe(200);
      expect(response.json<FactoryV2Snapshot>().meta.activity?.items).toEqual([
        {
          id: 'implementation:parked-owner:http-run',
          category: 'implementing',
          lifecycle: 'current',
          issue: 1,
          pullRequest: null,
          startedAt: '1970-01-01T00:00:02.500Z',
          reason: 'Implementing admitted issue',
        },
      ]);
    } finally {
      board.close();
      await app.close();
    }
  }
);

it(
  'reports only current admitted publication, preserving its start and simultaneous refresh through HTTP',
  drivingAdapterUnitTests,
  async () => {
    const { parkedSnapshot, pullObservation } = await import('./fixtures/v2.js');
    const input = parkedSnapshot(pullObservation(2), true);
    const source = input.jobs[0];
    if (source.kind !== 'job' || source.execution.kind !== 'found' || !source.delivery)
      throw new Error('Expected job fixture');
    const publishing = {
      ...source,
      publicationStartedAt: 2000,
      stageIndex: 2,
      acknowledgement: { stage: 'publication' as const, index: 2, acceptedAt: 2000 },
      execution: { ...source.execution, status: 'running', question: undefined },
      delivery: {
        ...source.delivery,
        question: undefined,
        stage: 'publication' as const,
        activity: undefined,
        active: true,
      },
    };
    const current: ScheduleSnapshot = {
      ...input,
      localWork: [],
      jobs: [publishing],
      observations: { ...input.observations, refreshActive: true, startedAt: 3000 },
    };
    const board = await liveBoard({ scopeId: 'publishing-activity', initial: current });
    const app = factoryServer(board);
    try {
      const activity = (await app.inject('/api/v2/board')).json<FactoryV2Snapshot>().meta.activity;
      expect(activity?.items).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            category: 'publishing',
            issue: 1,
            startedAt: '1970-01-01T00:00:02.000Z',
          }),
          expect.objectContaining({ category: 'refreshing-github' }),
        ])
      );
      expect(activity?.coverage).toContainEqual({
        category: 'publishing',
        state: 'complete',
        reason: null,
      });
      expect(activity).not.toHaveProperty('summary');
      await board.publish({
        ...current,
        observations: { ...current.observations, observedAt: 9000 },
      });
      expect(
        board.snapshot().meta.activity?.items.find((i) => i.category === 'publishing')?.startedAt
      ).toBe('1970-01-01T00:00:02.000Z');
      const acceptedPublication = { ...publishing, execution: { kind: 'ambiguous' as const } };
      await board.publish({ ...current, jobs: [acceptedPublication] });
      expect(board.snapshot().meta.activity?.items).toContainEqual(
        expect.objectContaining({ category: 'publishing', startedAt: '1970-01-01T00:00:02.000Z' })
      );
      for (const changed of [
        { ...acceptedPublication, stageIndex: 3 },
        { ...acceptedPublication, acknowledgement: undefined },
        { ...publishing, execution: { ...publishing.execution, status: 'completed' } },
        { ...publishing, delivery: { ...publishing.delivery, active: false } },
        { ...publishing, delivery: { ...publishing.delivery, ready: true } },
        { ...publishing, delivery: { ...publishing.delivery, landed: true } },
        { ...publishing, delivery: { ...publishing.delivery, activity: 'cancelled' as const } },
        {
          ...publishing,
          delivery: { ...publishing.delivery, activity: 'continuation-pending' as const },
        },
        {
          ...publishing,
          delivery: { ...publishing.delivery, activity: 'awaiting-answer' as const },
        },
        { ...publishing, delivery: { ...publishing.delivery, stage: 'review' as const } },
      ]) {
        await board.publish({ ...current, jobs: [changed] });
        expect(board.snapshot().meta.activity?.items.some((i) => i.category === 'publishing')).toBe(
          false
        );
      }
      await board.publish({
        ...current,
        jobs: [{ ...publishing, delivery: { ...publishing.delivery, activity: 'repairing' } }],
      });
      expect(board.snapshot().meta.activity?.items).toEqual(
        expect.arrayContaining([expect.objectContaining({ category: 'publishing', issue: 1 })])
      );
      await board.publish({ ...current, state: { ...current.state, admissions: [] } });
      expect(board.snapshot().meta.activity?.items.some((i) => i.category === 'publishing')).toBe(
        false
      );
    } finally {
      board.close();
      await app.close();
    }
  }
);

it.each([
  [0, false],
  [2, false],
  [0, true],
  [2, true],
] as const)(
  'distinguishes historical and current publication parking at stage %s with CI repair %s',
  drivingAdapterUnitTests,
  async (parkedIndex, ciRepair) => {
    const { parkedSnapshot, pullObservation } = await import('./fixtures/v2.js');
    const input = { ...parkedSnapshot(pullObservation(2), true) };
    const source = input.jobs[0];
    if (source.kind !== 'job' || source.execution.kind !== 'found' || !source.delivery)
      throw new Error('Expected job fixture');
    input.jobs = [
      {
        ...source,
        stageIndex: 2,
        publicationStartedAt: 2000,
        execution: { ...source.execution, status: 'running', question: undefined },
        delivery: {
          ...source.delivery,
          question: undefined,
          stage: 'publication',
          activity: ciRepair ? 'repairing' : undefined,
          ciRepair,
          active: true,
        },
      },
    ];
    input.localWork = [
      {
        intent: source.intent,
        control: {
          revision: 1,
          cancelled: false,
          claimed: [2],
          parked: { index: parkedIndex, question: { id: 'question', text: 'Retained question' } },
        },
      },
    ];
    const board = await liveBoard({ scopeId: 'publication-parking', initial: input });
    try {
      expect(
        board.snapshot().meta.activity?.items.filter((i) => i.category === 'publishing')
      ).toHaveLength(parkedIndex === 0 ? 1 : 0);
    } finally {
      board.close();
    }
  }
);

it(
  'translates initial gathering, completion and failure independently of routine refresh',
  drivingAdapterUnitTests,
  async () => {
    const input: ScheduleSnapshot = {
      ...initial,
      coordinationIdle: false,
      planningDiscovery: { current: [{ id: 'gather-1', startedAt: 500 }], outcome: 'unknown' },
      observations: {
        state: 'current',
        stale: false,
        observedAt: 800,
        facts: { issues: [], pullRequests: [] },
      },
    };
    const board = await liveBoard({ scopeId: 'gathering-http', initial: input });
    const app = factoryServer(board);
    try {
      const activity = (await app.inject('/api/v2/board')).json<FactoryV2Snapshot>().meta.activity;
      expect(activity?.items).toEqual([
        {
          id: 'gather-1',
          category: 'gathering-planning-context',
          lifecycle: 'current',
          startedAt: '1970-01-01T00:00:00.500Z',
          issue: null,
          pullRequest: null,
          reason: 'Collecting initial planning inputs',
        },
      ]);
      expect(
        activity?.coverage.find((c) => c.category === 'gathering-planning-context')?.state
      ).toBe('complete');
      expect(activity?.admissionReasons.map((r) => r.code)).not.toContain('no-ready-matches');
      await board.publish({
        ...input,
        planningDiscovery: { current: [], outcome: 'no-ready-matches', completedAt: 900 },
      });
      const complete = (await app.inject('/api/v2/board')).json<FactoryV2Snapshot>().meta.activity;
      expect(complete?.items).toEqual([]);
      expect(complete?.admissionReasons.map((r) => r.code)).toContain('no-ready-matches');
      expect(complete?.admissionReasons.map((r) => r.code)).toContain('planner-not-assessed');
      await board.publish({
        ...input,
        planningDiscovery: { current: [], outcome: 'unknown', failedAt: 950 },
      });
      const failed = (await app.inject('/api/v2/board')).json<FactoryV2Snapshot>().meta.activity;
      expect(failed?.items).toEqual([]);
      expect(failed?.admissionReasons.map((r) => r.code)).not.toContain('no-ready-matches');
      expect(failed?.admissionReasons.map((r) => r.code)).toContain('planner-not-assessed');
      await board.publish({ ...input, planningDiscovery: { current: [], outcome: 'unknown' } });
      const unattempted = (await app.inject('/api/v2/board')).json<FactoryV2Snapshot>().meta
        .activity;
      expect(unattempted?.admissionReasons.map((r) => r.code)).toContain('no-ready-matches');
    } finally {
      board.close();
      await app.close();
    }
  }
);

it.each([
  {
    name: 'newer ready candidate',
    observedAt: 2000,
    candidate: true,
    open: true,
    stale: false,
    error: undefined,
    expected: false,
  },
  {
    name: 'older ready candidate',
    observedAt: 500,
    candidate: true,
    open: true,
    stale: false,
    error: undefined,
    expected: true,
  },
  {
    name: 'newer closed candidate',
    observedAt: 2000,
    candidate: true,
    open: false,
    stale: false,
    error: undefined,
    expected: true,
  },
  {
    name: 'newer context-only issue',
    observedAt: 2000,
    candidate: false,
    open: true,
    stale: false,
    error: undefined,
    expected: true,
  },
  {
    name: 'stale but newer candidate evidence',
    observedAt: 2000,
    candidate: true,
    open: true,
    stale: true,
    error: undefined,
    expected: false,
  },
  {
    name: 'failed refresh retaining newer candidate evidence',
    observedAt: 2000,
    candidate: true,
    open: true,
    stale: false,
    error: 'offline',
    expected: false,
  },
])(
  'reconciles empty initial discovery with $name without inferring eligibility',
  drivingAdapterUnitTests,
  async (scenario) => {
    const { issueObservation } = await import('./fixtures/v2.js');
    const input: ScheduleSnapshot = {
      ...initial,
      coordinationIdle: true,
      planningDiscovery: { current: [], outcome: 'no-ready-matches', completedAt: 1000 },
      observations: {
        state: 'current',
        stale: false,
        observedAt: 500,
        facts: { issues: [], pullRequests: [] },
      },
    };
    const board = await liveBoard({ scopeId: 'discovery-newer-evidence', initial: input });
    try {
      expect(board.snapshot().meta.activity?.admissionReasons.map((r) => r.code)).toContain(
        'no-ready-matches'
      );
      await board.publish({
        ...input,
        observations: {
          state: scenario.error ? 'error' : 'current',
          stale: scenario.stale,
          error: scenario.error,
          observedAt: scenario.observedAt,
          facts: {
            issues: [issueObservation(725, { open: scenario.open, candidate: scenario.candidate })],
            pullRequests: [],
          },
        },
      });
      const codes = board.snapshot().meta.activity?.admissionReasons.map((r) => r.code);
      expect(codes?.includes('no-ready-matches')).toBe(scenario.expected);
      expect(codes).toContain('planner-not-assessed');
      expect(codes).not.toContain('planner-no-eligible');
    } finally {
      board.close();
    }
  }
);

it(
  'reports only current retained managed CI waits through the detailed endpoint',
  drivingAdapterUnitTests,
  async () => {
    const { parkedSnapshot, pullObservation } = await import('./fixtures/v2.js');
    const input = parkedSnapshot(pullObservation(2, { ci: 'PENDING' }), true);
    const owner = input.jobs[0];
    if (owner.kind !== 'job' || !owner.delivery) throw new Error('Expected job');
    const delivery = {
      ...owner.delivery,
      stage: 'ci' as const,
      activity: 'waiting-for-ci' as const,
      ready: false,
      landed: false,
      waitStartedAt: 2000,
      pr: {
        kind: 'found' as const,
        url: 'https://github.com/rafaeltab/wallpaperdb/pull/2',
        commit: owner.delivery.commit,
        ready: false,
        landed: false,
      },
    };
    const current = { ...owner, delivery };
    const snapshot = { ...input, jobs: [current] };
    const board = await liveBoard({ scopeId: 'ci-waits', initial: snapshot });
    const app = factoryServer(board);
    try {
      expect(board.snapshot().meta.activity?.items).toMatchObject([
        {
          category: 'waiting-for-ci',
          issue: 1,
          pullRequest: 2,
          startedAt: '1970-01-01T00:00:02.000Z',
        },
      ]);
      const response = await app.inject('/api/v2/board');
      expect(response.statusCode).toBe(200);
      expect(response.json<FactoryV2Snapshot>().meta.activity).toEqual(
        board.snapshot().meta.activity
      );
      await board.publish({
        ...snapshot,
        jobs: [{ ...current, delivery: { ...delivery, ready: true } }],
      });
      expect(board.snapshot().meta.activity?.items).toEqual([]);
      await board.publish({
        ...snapshot,
        jobs: [
          { ...current, delivery: { ...delivery, activity: 'repairing', stage: 'babysitting' } },
        ],
      });
      expect(board.snapshot().meta.activity?.items).toEqual([]);
      await board.publish({
        ...snapshot,
        jobs: [
          {
            ...current,
            delivery: {
              ...delivery,
              activity: 'waiting-for-github',
              stage: 'babysitting',
              active: false,
            },
          },
        ],
      });
      expect(board.snapshot().meta.activity?.items).toHaveLength(1);
      await board.publish({
        ...snapshot,
        jobs: [{ ...current, delivery: { ...delivery, pr: { ...delivery.pr, commit: 'wrong' } } }],
      });
      expect(board.snapshot().meta.activity?.items).toEqual([]);
      await board.publish({
        ...snapshot,
        jobs: [{ ...current, delivery: { ...delivery, waitCommit: 'validated-head' } }],
      });
      expect(board.snapshot().meta.activity?.items).toEqual([]);
      await board.publish({
        ...snapshot,
        jobs: [
          {
            ...current,
            delivery: {
              ...delivery,
              waitCommit: 'validated-head',
              pr: { ...delivery.pr, commit: 'validated-head' },
            },
          },
        ],
      });
      expect(board.snapshot().meta.activity?.items).toMatchObject([
        { id: 'ci-wait:parked-owner:unknown:validated-head' },
      ]);
      await board.publish({
        ...snapshot,
        jobs: [
          {
            ...current,
            delivery: {
              ...delivery,
              activity: 'continuation-pending',
              stage: 'babysitting',
              waitStartedAt: undefined,
            },
          },
        ],
      });
      expect(board.snapshot().meta.activity?.items).toMatchObject([
        {
          category: 'waiting-for-ci',
          startedAt: null,
          reason: 'Managed GitHub wait and continuation watchdog',
        },
      ]);
      await board.publish({ ...snapshot, state: { ...snapshot.state, admissions: [] } });
      expect(board.snapshot().meta.activity?.items).toEqual([]);
    } finally {
      board.close();
      await app.close();
    }
  }
);

it(
  'classifies running CI repair stages alongside current implementation reporting',
  drivingAdapterUnitTests,
  async () => {
    const { parkedSnapshot, pullObservation } = await import('./fixtures/v2.js');
    const input = parkedSnapshot(pullObservation(2), true);
    const owner = input.jobs[0];
    if (owner.kind !== 'job' || owner.execution.kind !== 'found' || !owner.delivery)
      throw new Error('Expected owner');
    const current = {
      ...owner,
      execution: { ...owner.execution, status: 'running', question: undefined },
      delivery: {
        ...owner.delivery,
        ciRepair: true,
        activity: 'repairing' as const,
        stage: 'babysitting' as const,
        question: undefined,
        active: true,
      },
    };
    const snapshot = {
      ...input,
      localWork: input.localWork.map((work) => ({
        ...work,
        control: { ...work.control, parked: undefined },
      })),
      jobs: [current],
    };
    const board = await liveBoard({ scopeId: 'repair-responsibility', initial: snapshot });
    try {
      expect(board.snapshot().meta.activity?.items).toMatchObject([
        { category: 'implementing', issue: 1, startedAt: null },
      ]);
      for (const [stage, category] of [
        ['implementation', 'implementing'],
        ['review', 'reviewing'],
        ['publication', 'publishing'],
      ] as const) {
        await board.publish({
          ...snapshot,
          jobs: [{ ...current, delivery: { ...current.delivery, stage } }],
        });
        expect(board.snapshot().meta.activity?.items).toMatchObject([{ category, issue: 1 }]);
      }
      await board.publish({
        ...snapshot,
        jobs: [{ ...current, execution: { ...current.execution, status: 'queued' } }],
      });
      expect(board.snapshot().meta.activity?.items).toEqual([]);
      await board.publish({
        ...snapshot,
        jobs: [{ ...current, delivery: { ...current.delivery, ciRepair: false } }],
      });
      expect(board.snapshot().meta.activity?.items).toMatchObject([
        { category: 'implementing', issue: 1 },
      ]);
      await board.publish({
        ...snapshot,
        jobs: [{ ...current, delivery: { ...current.delivery, ready: true } }],
      });
      expect(board.snapshot().meta.activity?.items).toEqual([]);
    } finally {
      board.close();
    }
  }
);

it(
  'reports retained managed answer waits independently of capacity and removes resolved responsibility',
  drivingAdapterUnitTests,
  async () => {
    const { parkedSnapshot, pullObservation } = await import('./fixtures/v2.js');
    const source = parkedSnapshot(pullObservation(2), false);
    const current = source.jobs[0];
    if (current.kind !== 'job' || !current.delivery) throw new Error('Expected managed job');
    const question = { id: 'q1', text: 'Choose', startedAt: 1500 };
    const input: ScheduleSnapshot = {
      ...source,
      coordinationIdle: true,
      jobs: [{ ...current, delivery: { ...current.delivery, question } }],
    };
    const board = await liveBoard({ scopeId: 'answer-waits', initial: input });
    const expected = [
      { category: 'waiting-for-answers', issue: 1, startedAt: '1970-01-01T00:00:01.500Z' },
    ];
    expect(board.snapshot().meta.activity?.items).toMatchObject(expected);
    expect(Object.values(board.snapshot().entities.jobs)[0].occupiesCapacity).toBe(false);
    await board.publish({ ...input, observations: { ...input.observations, observedAt: 9000 } });
    expect(board.snapshot().meta.activity?.items).toMatchObject(expected);
    for (const activity of ['resume-pending', 'manual-recovery'] as const) {
      await board.publish({
        ...input,
        jobs: [{ ...current, delivery: { ...current.delivery, question: undefined, activity } }],
      });
      expect(board.snapshot().meta.activity?.items).toEqual([]);
    }
    await board.publish({
      ...input,
      jobs: [{ ...current, delivery: { ...current.delivery, question, ready: true } }],
    });
    expect(board.snapshot().meta.activity?.items).toEqual([]);
    board.close();
  }
);

it(
  'projects an inactive manual recovery question until the recovery completes',
  capabilityTests,
  async () => {
    const { pullObservation } = await import('./fixtures/v2.js');
    const recovery = {
      issue: 1,
      pr: 'https://github.com/rafaeltab/wallpaperdb/pull/2',
      phase: 'manual-recovery',
      classification: 'COMPLEX',
      active: false,
      question: 'Approve recovery?',
      questionId: 'recovery-question',
      progress: 'Operator response needed',
    } as const;
    const input: ScheduleSnapshot = {
      ...initial,
      observations: {
        state: 'current',
        stale: false,
        observedAt: 1000,
        facts: { issues: [], pullRequests: [pullObservation(2)] },
      },
      recoveries: [recovery],
    };
    const board = await boardCapability({ scopeId: 'inactive-recovery-question', initial: input });
    const id = 'maintenance:1/2';

    expect(board.snapshot().entities.maintenance[id]).toMatchObject({
      pullRequestId: 'pr:rafaeltab/wallpaperdb/2',
      phase: 'manual-recovery',
      resolution: 'complex',
      progress: 'Awaiting an answer in the recovery thread.',
      occupiesCapacity: false,
    });
    await Effect.runPromise(
      board.publish({ ...input, recoveries: [{ ...recovery, phase: 'complete' }] })
    );
    expect(board.snapshot().entities.maintenance[id]).toBeUndefined();
  }
);

it(
  'exposes simultaneous job and recovery answer waits with their own timestamps through HTTP',
  drivingAdapterUnitTests,
  async () => {
    const { parkedSnapshot, pullObservation } = await import('./fixtures/v2.js');
    const input: ScheduleSnapshot = {
      ...parkedSnapshot(pullObservation(2), false),
      recoveries: [
        {
          issue: 1,
          pr: 'https://github.com/rafaeltab/wallpaperdb/pull/2',
          phase: 'awaiting-answer',
          active: false,
          question: 'Approve recovery?',
          questionId: 'recovery-question',
          questionStartedAt: 2500,
          progress: 'Parked',
        },
      ],
    };
    const board = await liveBoard({ scopeId: 'answer-http', initial: input });
    const app = factoryServer(board);
    try {
      const activity = (await app.inject('/api/v2/board')).json<FactoryV2Snapshot>().meta.activity;
      expect(activity?.items).toMatchObject([
        { category: 'waiting-for-answers', issue: 1, startedAt: null },
        {
          category: 'waiting-for-answers',
          issue: 1,
          pullRequest: 2,
          startedAt: '1970-01-01T00:00:02.500Z',
        },
      ]);
      expect(activity).not.toHaveProperty('summary');
      for (const phase of ['waiting-capacity', 'complete', 'manual-recovery'] as const) {
        await board.publish({
          ...input,
          jobs: [],
          localWork: [],
          recoveries: input.recoveries?.map((r) => ({ ...r, phase })),
        });
        expect(board.snapshot().meta.activity?.items).toEqual([]);
      }
    } finally {
      board.close();
      await app.close();
    }
  }
);

it.each(['answered', 'cancelled', 'retired', 'stale-stage', 'unmanaged'])(
  'excludes %s answer waits',
  drivingAdapterUnitTests,
  async (state) => {
    const { parkedSnapshot, pullObservation } = await import('./fixtures/v2.js');
    const input = parkedSnapshot(pullObservation(2), false);
    const current = input.jobs[0];
    if (current.kind !== 'job' || current.execution.kind !== 'found')
      throw new Error('Expected job');
    const board = await liveBoard({
      scopeId: `exclude-${state}`,
      initial: {
        ...input,
        state: { ...input.state, admissions: state === 'unmanaged' ? [] : input.state.admissions },
        jobs: [
          {
            ...current,
            stageIndex: state === 'stale-stage' ? 2 : 0,
            execution: {
              ...current.execution,
              closedQuestions: state === 'answered' ? ['q1'] : [],
            },
            delivery: state === 'stale-stage' ? undefined : current.delivery,
          },
        ],
        localWork: input.localWork.map((w) => ({
          ...w,
          control: {
            ...w.control,
            cancelled: state === 'cancelled',
            released: state === 'retired',
          },
        })),
      },
    });
    expect(board.snapshot().meta.activity?.items).toEqual([]);
    board.close();
  }
);

it(
  'does not revive a closed parked request when execution becomes unavailable',
  drivingAdapterUnitTests,
  async () => {
    const { parkedSnapshot, pullObservation } = await import('./fixtures/v2.js');
    const input = parkedSnapshot(pullObservation(2), false);
    const current = input.jobs[0];
    if (current.kind !== 'job') throw new Error('Expected job');
    const localWork = input.localWork.map((w) => ({
      ...w,
      control: {
        ...w.control,
        parked: w.control.parked ? { ...w.control.parked, closed: true } : undefined,
      },
    }));
    const board = await liveBoard({
      scopeId: 'closed-unavailable',
      initial: { ...input, localWork },
    });
    expect(board.snapshot().meta.activity?.items).toEqual([]);
    await board.publish({
      ...input,
      localWork,
      jobs: [
        {
          ...current,
          delivery: undefined,
          execution: { kind: 'unverified', threadId: 't1', status: 'unknown' },
        },
      ],
    });
    expect(board.snapshot().meta.activity?.items).toEqual([]);
    const nextQuestion = { id: 'q2', text: 'New decision?', startedAt: 5000 };
    await board.publish({
      ...input,
      localWork,
      jobs: [
        {
          ...current,
          delivery: {
            stage: 'implementation',
            commit: current.intent.base,
            ready: false,
            landed: false,
            question: nextQuestion,
          },
        },
      ],
    });
    expect(board.snapshot().meta.activity?.items).toMatchObject([
      {
        category: 'waiting-for-answers',
        reason: 'New decision?',
        startedAt: '1970-01-01T00:00:05.000Z',
      },
    ]);
    board.close();
  }
);

it(
  'reports a directly observed managed question before publication reconciliation can park it',
  drivingAdapterUnitTests,
  async () => {
    const { parkedSnapshot, pullObservation } = await import('./fixtures/v2.js');
    const source = parkedSnapshot(pullObservation(2), false);
    const current = source.jobs[0];
    if (current.kind !== 'job' || current.execution.kind !== 'found')
      throw new Error('Expected job');
    const question = {
      id: 'publication-question',
      text: 'Choose publication behavior?',
      startedAt: 7000,
    };
    const board = await liveBoard({
      scopeId: 'observed-answer',
      initial: {
        ...source,
        localWork: source.localWork.map((w) => ({
          ...w,
          control: { ...w.control, parked: undefined },
        })),
        jobs: [
          {
            ...current,
            stageIndex: 2,
            resume: undefined,
            execution: { ...current.execution, question },
            delivery: {
              stage: 'publication',
              commit: current.intent.base,
              ready: false,
              landed: false,
            },
          },
        ],
      },
    });
    expect(board.snapshot().meta.activity?.items).toMatchObject([
      {
        category: 'waiting-for-answers',
        issue: 1,
        startedAt: '1970-01-01T00:00:07.000Z',
        reason: 'Choose publication behavior?',
      },
    ]);
    board.close();
  }
);

it(
  'keeps the reconciled current question ahead of an older execution question',
  drivingAdapterUnitTests,
  async () => {
    const { parkedSnapshot, pullObservation } = await import('./fixtures/v2.js');
    const input = parkedSnapshot(pullObservation(2), false);
    const current = input.jobs[0];
    if (current.kind !== 'job' || current.execution.kind !== 'found' || !current.delivery)
      throw new Error('Expected job');
    const oldQuestion = { id: 'old', text: 'Old decision', startedAt: 1000 };
    const currentQuestion = { id: 'new', text: 'Current decision', startedAt: 2000 };
    const board = await liveBoard({
      scopeId: 'ordered-question',
      initial: {
        ...input,
        jobs: [
          {
            ...current,
            controlRevision: 1,
            execution: {
              ...current.execution,
              question: oldQuestion,
              run: { id: 'run-1', ordinal: 1 },
            },
            delivery: { ...current.delivery, question: currentQuestion },
          },
        ],
      },
    });
    expect(board.snapshot().meta.activity?.items).toMatchObject([
      { reason: 'Current decision', startedAt: '1970-01-01T00:00:02.000Z' },
    ]);
    await board.publish({
      ...input,
      jobs: [
        {
          ...current,
          controlRevision: 1,
          execution: { ...current.execution, question: oldQuestion },
          delivery: { ...current.delivery, question: undefined, activity: 'resume-pending' },
        },
      ],
    });
    expect(board.snapshot().meta.activity?.items).toEqual([]);
    board.close();
  }
);

it(
  'uses retained answer observation and timing while unavailable instead of stale execution parking',
  drivingAdapterUnitTests,
  async () => {
    const { parkedSnapshot, pullObservation } = await import('./fixtures/v2.js');
    const input = parkedSnapshot(pullObservation(42), false);
    const current = input.jobs[0];
    if (current.kind !== 'job') throw new Error('Expected job');
    const localWork = input.localWork.map((w) => ({
      ...w,
      control: {
        ...w.control,
        answerWait: {
          index: 0,
          run: { id: 'run-2', ordinal: 2 },
          question: { id: 'q2', text: 'Current wait', startedAt: 2000 },
        },
      },
    }));
    const jobs: ScheduleSnapshot['jobs'] = [
      {
        ...current,
        stageIndex: 0,
        delivery: undefined,
        execution: { kind: 'unverified', threadId: 't1', status: 'unknown' },
      },
    ];
    const board = await liveBoard({
      scopeId: 'retained-answer',
      initial: { ...input, localWork, jobs },
    });
    expect(board.snapshot().meta.activity?.items).toMatchObject([
      { reason: 'Current wait', startedAt: '1970-01-01T00:00:02.000Z' },
    ]);
    await board.publish({
      ...input,
      localWork,
      jobs: [
        {
          ...current,
          stageIndex: 0,
          delivery: {
            stage: 'implementation',
            commit: current.intent.base,
            ready: false,
            landed: false,
            question: { id: 'q2', text: 'Current wait' },
          },
        },
      ],
    });
    expect(board.snapshot().meta.activity?.items).toMatchObject([
      { startedAt: '1970-01-01T00:00:02.000Z' },
    ]);
    await board.publish({
      ...input,
      jobs,
      localWork: localWork.map((w) => ({
        ...w,
        control: {
          ...w.control,
          answerWait: { ...w.control.answerWait, closed: true },
          parked: undefined,
        },
      })),
    });
    expect(board.snapshot().meta.activity?.items).toEqual([]);
    board.close();
  }
);

it(
  'applies retained answer-run freshness to reconciled delivery and legacy parked fallback',
  drivingAdapterUnitTests,
  async () => {
    const { parkedSnapshot, pullObservation } = await import('./fixtures/v2.js');
    const input = parkedSnapshot(pullObservation(42), false);
    const current = input.jobs[0];
    if (current.kind !== 'job' || current.execution.kind !== 'found' || !current.delivery)
      throw new Error('Expected job');
    const jobs: ScheduleSnapshot['jobs'] = [
      {
        ...current,
        stageIndex: 0,
        controlRevision: 1,
        execution: { ...current.execution, run: { id: 'old-run', ordinal: 1 } },
        delivery: {
          ...current.delivery,
          question: { id: 'stale-question', text: 'Stale', startedAt: 1000 },
        },
      },
    ];
    const localWork = input.localWork.map((w) => ({
      ...w,
      control: {
        ...w.control,
        answerWait: {
          index: 0,
          run: { id: 'run-2', ordinal: 2 },
          question: { id: 'q2', text: 'Current', startedAt: 2000 },
          closed: true,
        },
      },
    }));
    const board = await liveBoard({
      scopeId: 'retained-run-freshness',
      initial: { ...input, jobs, localWork },
    });
    expect(board.snapshot().meta.activity?.items).toEqual([]);
    const unavailableJobs: ScheduleSnapshot['jobs'] = [
      {
        ...current,
        stageIndex: 0,
        delivery: undefined,
        execution: { kind: 'unverified', threadId: 't1', status: 'unknown' },
      },
    ];
    const staleParking = localWork.map((w) => ({
      ...w,
      control: {
        ...w.control,
        parked: {
          index: 0,
          run: { id: 'old-run', ordinal: 1 },
          question: { id: 'stale-parked', text: 'Stale parked decision', startedAt: 500 },
        },
      },
    }));
    await board.publish({ ...input, jobs: unavailableJobs, localWork: staleParking });
    expect(board.snapshot().meta.activity?.items).toEqual([]);
    await board.publish({
      ...input,
      jobs: unavailableJobs,
      localWork: localWork.map((w) => ({
        ...w,
        control: {
          ...w.control,
          parked: {
            index: 0,
            run: { id: 'new-run', ordinal: 3 },
            question: { id: 'new-parked', text: 'New parked decision', startedAt: 3000 },
          },
        },
      })),
    });
    expect(board.snapshot().meta.activity?.items).toMatchObject([
      { reason: 'New parked decision', startedAt: '1970-01-01T00:00:03.000Z' },
    ]);
    await board.publish({
      ...input,
      jobs,
      localWork: localWork.map((w) => ({
        ...w,
        control: { ...w.control, answerWait: { ...w.control.answerWait, closed: false } },
      })),
    });
    expect(board.snapshot().meta.activity?.items).toMatchObject([
      { reason: 'Current', startedAt: '1970-01-01T00:00:02.000Z' },
    ]);
    board.close();
  }
);

it(
  'translates retained recovery answers while binding is unavailable and excludes confirmed transitions',
  drivingAdapterUnitTests,
  async () => {
    const recovery = {
      issue: 4,
      pr: 'https://github.com/rafaeltab/wallpaperdb/pull/104',
      progress: 'Recovery launch pending reconciliation',
      bindingAvailable: false,
      answerWait: { id: 'recovery-q', text: 'Choose recovery behavior?', startedAt: 2000 },
    };
    const board = await liveBoard({
      scopeId: 'retained-recovery-answer',
      initial: { ...initial, recoveries: [recovery] },
    });
    const app = factoryServer(board);
    try {
      const response = await app.inject('/api/v2/board');
      expect(response.statusCode).toBe(200);
      expect(response.json<FactoryV2Snapshot>().meta.activity?.items).toMatchObject([
        {
          category: 'waiting-for-answers',
          issue: 4,
          startedAt: '1970-01-01T00:00:02.000Z',
          reason: 'Choose recovery behavior?',
        },
      ]);
      for (const phase of ['waiting-capacity', 'manual-recovery', 'complete'] as const) {
        await board.publish({ ...initial, recoveries: [{ ...recovery, phase }] });
        expect(board.snapshot().meta.activity?.items).toEqual([]);
      }
      await board.publish({ ...initial, recoveries: [{ ...recovery, bindingAvailable: true }] });
      expect(board.snapshot().meta.activity?.items).toEqual([]);
    } finally {
      await app.close();
      board.close();
    }
  }
);

it(
  'retains provisional CI repair activity before delivery reconciliation',
  drivingAdapterUnitTests,
  async () => {
    const { parkedSnapshot, pullObservation } = await import('./fixtures/v2.js');
    const input = parkedSnapshot(pullObservation(2), true);
    const owner = input.jobs[0];
    if (owner.kind !== 'job' || owner.execution.kind !== 'found' || !owner.delivery)
      throw new Error('Expected managed owner');
    const snapshot: ScheduleSnapshot = {
      ...input,
      localWork: input.localWork.map((work) => ({
        ...work,
        control: { ...work.control, parked: undefined },
      })),
      jobs: [
        {
          ...owner,
          execution: {
            ...owner.execution,
            status: 'running',
            run: { id: 'repair', ordinal: 1, startedAt: 1500 },
            question: undefined,
          },
          delivery: {
            stage: 'babysitting',
            ciRepair: true,
            commit: owner.delivery.commit,
            ready: false,
            landed: false,
          },
        },
      ],
    };
    const board = await liveBoard({ scopeId: 'provisional-repair-activity', initial: snapshot });
    try {
      expect(board.snapshot().meta.activity?.items).toEqual([
        {
          id: 'ci-repair:parked-owner:unknown:babysitting',
          category: 'implementing',
          lifecycle: 'current',
          issue: 1,
          pullRequest: null,
          startedAt: null,
          reason: 'Repairing managed CI failures',
        },
      ]);
      await board.publish({ ...snapshot, state: { ...snapshot.state, admissions: [] } });
      expect(board.snapshot().meta.activity?.items).toEqual([]);
      await board.publish({
        ...snapshot,
        localWork: snapshot.localWork.map((work) => ({
          ...work,
          control: {
            ...work.control,
            retirement: {
              publication: {
                url: 'https://github.com/rafaeltab/wallpaperdb/pull/2',
                commit: owner.intent.base,
              },
              execution: { threadId: 't1', status: 'completed' },
            },
          },
        })),
      });
      expect(board.snapshot().meta.activity?.items).toEqual([]);
    } finally {
      board.close();
    }
  }
);

it.each(['running', 'waiting'])(
  'reports current independent and repair reviews with actual run starts alongside implementation and refresh: %s',
  drivingAdapterUnitTests,
  async (status) => {
    const { stoppedImplementationSnapshot } = await import('./fixtures/v2.js');
    const input = stoppedImplementationSnapshot();
    const source = input.jobs[0];
    if (source.kind !== 'job' || source.execution.kind !== 'found') throw new Error('Missing job');
    const review = {
      ...source,
      stageIndex: 2,
      execution: {
        ...source.execution,
        status,
        run: { id: 'review', ordinal: 2, startedAt: 2500 },
      },
      delivery: {
        stage: 'review' as const,
        commit: source.intent.base,
        ready: false,
        landed: false,
        active: true,
      },
    };
    const snapshot = {
      ...input,
      jobs: [review],
      observations: { ...input.observations, refreshActive: true, startedAt: 3000 },
    };
    const board = await liveBoard({ scopeId: 'current-review', initial: snapshot });
    const app = factoryServer(board);
    try {
      const expected = {
        category: 'reviewing',
        lifecycle: 'current',
        issue: 1,
        startedAt: '1970-01-01T00:00:02.500Z',
      };
      expect(board.snapshot().meta.activity?.items).toEqual(
        expect.arrayContaining([
          expect.objectContaining(expected),
          expect.objectContaining({ category: 'refreshing-github' }),
        ])
      );
      expect(board.snapshot().meta.activity?.coverage).toContainEqual({
        category: 'reviewing',
        state: 'complete',
        reason: null,
      });
      const response = await app.inject('/api/v2/board');
      expect(response.statusCode).toBe(200);
      const activity = response.json<FactoryV2Snapshot>().meta.activity;
      expect(activity).toEqual(board.snapshot().meta.activity);
      expect(activity).not.toHaveProperty('status');
      expect(activity).not.toHaveProperty('summary');
      const repair = {
        ...review,
        delivery: { ...review.delivery, ciRepair: true, activity: 'repairing' as const },
      };
      await board.publish({ ...snapshot, jobs: [repair] });
      expect(
        board.snapshot().meta.activity?.items.filter((i) => i.category === 'reviewing')
      ).toMatchObject([expected]);
      await board.publish({
        ...snapshot,
        jobs: [
          { ...review, execution: { ...review.execution, run: { id: 'legacy', ordinal: 3 } } },
        ],
      });
      expect(board.snapshot().meta.activity?.items).toContainEqual(
        expect.objectContaining({ category: 'reviewing', startedAt: null })
      );
      const implementing = {
        ...review,
        execution: { ...review.execution, status: 'running' },
        intent: { ...review.intent, id: 'other', issue: 2 },
        delivery: { ...review.delivery, stage: 'implementation' as const },
      };
      await board.publish({
        ...snapshot,
        state: {
          ...snapshot.state,
          admissions: [...snapshot.state.admissions, { ...snapshot.state.admissions[0], issue: 2 }],
        },
        jobs: [review, implementing],
      });
      expect(board.snapshot().meta.activity?.items.map((i) => i.category)).toEqual(
        expect.arrayContaining(['reviewing', 'implementing', 'refreshing-github'])
      );
      await board.publish({
        ...snapshot,
        jobs: [{ ...review, delivery: { ...review.delivery, stage: 'publication' } }],
      });
      expect(board.snapshot().meta.activity?.items.some((i) => i.category === 'reviewing')).toBe(
        false
      );
    } finally {
      board.close();
      await app.close();
    }
  }
);

it.each([
  'queued',
  'preparing',
  'starting',
  'completed',
  'idle',
  'cancelled',
  'failed',
  'interrupted',
  'rolled_back',
])('excludes review that is not underway: %s', drivingAdapterUnitTests, async (status) => {
  const { stoppedImplementationSnapshot } = await import('./fixtures/v2.js');
  const input = stoppedImplementationSnapshot();
  const source = input.jobs[0];
  if (source.kind !== 'job' || source.execution.kind !== 'found') throw new Error('Missing job');
  const board = await liveBoard({
    scopeId: `review-${status}`,
    initial: {
      ...input,
      jobs: [
        {
          ...source,
          execution: { ...source.execution, status },
          delivery: {
            stage: 'review',
            ciRepair: true,
            commit: source.intent.base,
            ready: false,
            landed: false,
          },
        },
      ],
    },
  });
  try {
    expect(board.snapshot().meta.activity?.items.filter((i) => i.category === 'reviewing')).toEqual(
      []
    );
  } finally {
    board.close();
  }
});

it.each([
  'unmanaged',
  'cancelled',
  'released',
  'retired',
  'parked',
  'recovery',
  'question',
  'ready',
  'landed',
  'inactive',
  'failed-observation',
  'pending',
] as const)('excludes %s review ownership', drivingAdapterUnitTests, async (condition) => {
  const { stoppedImplementationSnapshot } = await import('./fixtures/v2.js');
  const input = stoppedImplementationSnapshot();
  const source = input.jobs[0];
  if (source.kind !== 'job' || source.execution.kind !== 'found') throw new Error('Missing job');
  const snapshot: ScheduleSnapshot = {
    ...input,
    state: { ...input.state, admissions: condition === 'unmanaged' ? [] : input.state.admissions },
    observations:
      condition === 'failed-observation'
        ? {
            ...input.observations,
            items: {
              [`job:${source.intent.id}`]: {
                failedAt: 10,
                generation: 1,
                sequence: 1,
                attemptedAt: 10,
              },
            },
          }
        : input.observations,
    localWork: input.localWork.map((work) => ({
      ...work,
      control: {
        ...work.control,
        cancelled: condition === 'cancelled',
        released: condition === 'released',
        retirement:
          condition === 'retired'
            ? {
                publication: {
                  url: 'https://github.com/rafaeltab/wallpaperdb/pull/2',
                  commit: source.intent.base,
                  base: source.intent.base,
                },
                execution: { threadId: 'owner', status: 'completed' },
              }
            : undefined,
        parked:
          condition === 'parked' ? { index: 2, question: { id: 'q', text: 'Choose' } } : undefined,
        dependencyRecovery:
          condition === 'recovery'
            ? { index: 2, run: { id: 'r', ordinal: 1 }, progress: 'recovering' }
            : undefined,
      },
    })),
    jobs: [
      {
        ...source,
        stageIndex: 2,
        execution: {
          ...source.execution,
          status: 'running',
          question: condition === 'question' ? { id: 'q', text: 'Choose' } : undefined,
        },
        delivery: {
          stage: 'review',
          commit: source.intent.base,
          ready: condition === 'ready',
          landed: condition === 'landed',
          active: condition !== 'inactive',
          activity: condition === 'pending' ? 'continuation-pending' : undefined,
        },
      },
    ],
  };
  const board = await liveBoard({ scopeId: `review-${condition}`, initial: snapshot });
  try {
    expect(board.snapshot().meta.activity?.items.filter((i) => i.category === 'reviewing')).toEqual(
      []
    );
  } finally {
    board.close();
  }
});

it(
  'translates simultaneous planning facts and distinct assessment evidence through the existing endpoint',
  drivingAdapterUnitTests,
  async () => {
    const input: ScheduleSnapshot = {
      ...initial,
      coordinationIdle: false,
      planningActivity: { current: { id: 'model:724', startedAt: 500 } },
      observations: { state: 'loading', stale: false, refreshActive: true, startedAt: 700 },
    };
    const board = await liveBoard({ scopeId: 'planning-activity', initial: input });
    const app = factoryServer(board);
    try {
      const activity = (await app.inject('/api/v2/board')).json<FactoryV2Snapshot>().meta.activity;
      expect(activity?.items).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            id: 'model:724',
            category: 'planning',
            lifecycle: 'current',
            startedAt: '1970-01-01T00:00:00.500Z',
            issue: null,
            pullRequest: null,
          }),
          expect.objectContaining({ category: 'refreshing-github' }),
        ])
      );
      expect(activity?.coverage.find((c) => c.category === 'planning')?.state).toBe('complete');
      expect(activity).not.toHaveProperty('summary');
      await board.publish({
        ...input,
        planningActivity: {
          assessment: { outcome: 'no-eligible', startedAt: 500, observedAt: 900 },
        },
      });
      const assessed = (await app.inject('/api/v2/board')).json<FactoryV2Snapshot>().meta.activity;
      expect(assessed?.items.some((i) => i.category === 'planning')).toBe(false);
      expect(assessed?.admissionReasons.map((r) => r.code)).toContain('planner-no-eligible');
      expect(assessed?.admissionReasons.map((r) => r.code)).not.toContain('planner-not-assessed');
      await board.publish({
        ...input,
        planningActivity: {
          assessment: { outcome: 'no-eligible', startedAt: 500, observedAt: 900 },
        },
        observations: {
          state: 'current',
          stale: false,
          observedAt: 950,
          facts: { issues: [], pullRequests: [] },
        },
      });
      const stale = (await app.inject('/api/v2/board')).json<FactoryV2Snapshot>().meta.activity;
      expect(stale?.admissionReasons.map((r) => r.code)).toContain('planner-not-assessed');
      expect(stale?.admissionReasons.map((r) => r.code)).toContain('no-ready-matches');
      expect(stale?.admissionReasons.map((r) => r.code)).not.toContain('planner-no-eligible');
    } finally {
      board.close();
      await app.close();
    }
  }
);

it.each(['Rejected unsafe selection', 'Included PR unavailable'])(
  'keeps eligibility unknown for a retained current preview with %s',
  drivingAdapterUnitTests,
  async (reason) => {
    const input: ScheduleSnapshot = { ...initial, planningActivity: {} };
    const id = '00000000-0000-4000-8000-000000000724';
    const board = await liveBoard({
      scopeId: 'rejected-assessment',
      initial: input,
      commands: {
        execute: () =>
          Effect.succeed({ state: 'succeeded', result: { planId: `plan:${id}` }, reasons: [] }),
      },
    });
    const action = Object.values(board.snapshot().entities.actions).find(
      (a) => a.kind === 'preview-plan'
    );
    if (action?.availability.state !== 'available') throw new Error('Expected preview action');
    await board.submit({
      commandId: '10000000-0000-4000-8000-000000000724',
      actionId: action.id,
      precondition: action.availability.precondition,
      kind: 'preview-plan',
      payload: {},
    });
    await board.idle();
    await board.publish(input, {
      id,
      revision: 1,
      startedAt: 500,
      deadline: 10000,
      phase: 'succeeded',
      finishedAt: 900,
      result: {
        kind: 'preview',
        selected: [],
        rejected: [{ issue: 580, reason }],
        input: { issues: [] },
      },
    });
    expect(board.snapshot().entities.plans[`plan:${id}`].applicability).toBe('current');
    const app = factoryServer(board);
    try {
      const reasons = (await app.inject('/api/v2/board'))
        .json<FactoryV2Snapshot>()
        .meta.activity?.admissionReasons.map((r) => r.code);
      expect(reasons).toContain('planner-not-assessed');
      expect(reasons).not.toContain('planner-no-eligible');
    } finally {
      board.close();
      await app.close();
    }
  }
);

it.each(['eligible', 'no-eligible'] as const)(
  'invalidates %s assessment after newer planning discovery failure and accepts a later assessment',
  drivingAdapterUnitTests,
  async (outcome) => {
    const { issueObservation } = await import('./fixtures/v2.js');
    let now = 1000;
    const input: ScheduleSnapshot = {
      ...initial,
      coordinationIdle: true,
      observations: {
        state: 'current',
        stale: false,
        observedAt: 400,
        facts: { issues: [issueObservation(580)], pullRequests: [] },
      },
      planningDiscovery: { current: [], outcome: 'ready-matches', completedAt: 450, failedAt: 300 },
      planningActivity: { assessment: { outcome, startedAt: 500, observedAt: 900 } },
    };
    const board = await liveBoard({
      scopeId: `discovery-failure-${outcome}`,
      initial: input,
      now: () => now,
    });
    const reasons = () =>
      board.snapshot().meta.activity?.admissionReasons.map((reason) => reason.code);
    try {
      expect(reasons()).not.toContain('planner-not-assessed');
      expect(reasons()?.includes('planner-no-eligible')).toBe(outcome === 'no-eligible');
      const failed: ScheduleSnapshot = {
        ...input,
        planningDiscovery: { current: [], outcome: 'unknown', completedAt: 450, failedAt: 950 },
      };
      await board.publish(failed);
      expect(reasons()).toContain('planner-not-assessed');
      expect(reasons()).not.toContain('planner-no-eligible');
      now = 1200;
      await board.publish({
        ...failed,
        planningDiscovery: {
          current: [],
          outcome: 'ready-matches',
          completedAt: 1050,
          failedAt: 950,
        },
        planningActivity: { assessment: { outcome, startedAt: 1060, observedAt: 1100 } },
      });
      expect(reasons()).not.toContain('planner-not-assessed');
      expect(reasons()?.includes('planner-no-eligible')).toBe(outcome === 'no-eligible');
    } finally {
      board.close();
    }
  }
);
it(
  'reports only current managed restacks through every processing phase and the HTTP contract',
  drivingAdapterUnitTests,
  async () => {
    const recovery = {
      issue: 1,
      pr: 'https://github.com/rafaeltab/wallpaperdb/pull/101',
      phase: 'resolving' as const,
      active: true,
      progress: 'Replaying',
      startedAt: 2000,
    };
    const input: ScheduleSnapshot = { ...initial, recoveries: [recovery] };
    const board = await liveBoard({ scopeId: 'restack-activity', initial: input });
    const app = factoryServer(board);
    try {
      for (const phase of ['resolving', 'reviewing', 'verifying', 'publishing'] as const) {
        await board.publish({
          ...input,
          recoveries: [
            { ...recovery, phase },
            {
              ...recovery,
              issue: 2,
              pr: 'https://github.com/rafaeltab/wallpaperdb/pull/102',
              startedAt: 3000,
            },
            ...Array.from({ length: 8 }, (_, i) => ({
              ...recovery,
              issue: i + 3,
              phase: 'waiting-capacity' as const,
              active: false,
            })),
            { ...recovery, issue: 20, phase: 'complete', active: false },
            { ...recovery, issue: 21, phase: 'manual-recovery', active: false },
            { ...recovery, issue: 22, bindingAvailable: false, phase: undefined },
          ],
        });
        const activity = (await app.inject('/api/v2/board')).json<FactoryV2Snapshot>().meta
          .activity;
        expect(activity?.items).toMatchObject([
          {
            category: 'restacking',
            issue: 1,
            pullRequest: 101,
            startedAt: '1970-01-01T00:00:02.000Z',
          },
          {
            category: 'restacking',
            issue: 2,
            pullRequest: 102,
            startedAt: '1970-01-01T00:00:03.000Z',
          },
        ]);
        expect(activity?.items).toHaveLength(2);
        expect(activity).not.toHaveProperty('status');
      }
      await board.publish({
        ...input,
        recoveries: [
          {
            ...recovery,
            phase: 'awaiting-answer',
            active: false,
            question: 'Choose',
            questionId: 'q',
          },
        ],
      });
      expect(board.snapshot().meta.activity?.items.map((i) => i.category)).toEqual([
        'waiting-for-answers',
      ]);
      await board.publish({ ...input, recoveries: [{ ...recovery, phase: 'complete' }] });
      expect(board.snapshot().meta.activity?.items).toEqual([]);
    } finally {
      await app.close();
      board.close();
    }
  }
);

it(
  'gives live restack ownership precedence over job publication and keeps manual outcomes uncertain',
  drivingAdapterUnitTests,
  async () => {
    const { parkedSnapshot, pullObservation } = await import('./fixtures/v2.js');
    const pull = pullObservation(101);
    const input = { ...parkedSnapshot(pull, true) };
    const owner = input.jobs[0];
    if (owner.kind !== 'job' || owner.execution.kind !== 'found') throw new Error('Missing owner');
    input.localWork = [];
    input.jobs = [
      {
        ...owner,
        execution: { ...owner.execution, status: 'running' },
        delivery: {
          stage: 'publication',
          ready: false,
          landed: false,
          commit: pull.head,
          pr: { kind: 'found', url: pull.url, commit: pull.head, ready: false, landed: false },
        },
      },
    ];
    input.restackActivities = [
      {
        issue: 1,
        pr: pull.url,
        phase: 'publishing',
        active: true,
        progress: 'Publishing',
        startedAt: 2000,
      },
    ];
    const board = await liveBoard({ scopeId: 'restack-ownership', initial: input });
    try {
      expect(board.snapshot().meta.activity?.items.map((i) => i.category)).toEqual(['restacking']);
      await board.publish({
        ...initial,
        coordinationIdle: true,
        restackActivities: [
          {
            issue: 1,
            pr: pull.url,
            phase: 'manual-recovery',
            active: false,
            progress: 'Manual intervention',
          },
        ],
      });
      expect(board.snapshot().meta.activity?.items).toEqual([]);
      expect(board.snapshot().meta.activity?.unresolved.length).toBeGreaterThan(0);
    } finally {
      board.close();
    }
  }
);

it(
  'exposes live reconciliation and retains uncertainty after investigation stops',
  drivingAdapterUnitTests,
  async () => {
    const input: ScheduleSnapshot = {
      ...initial,
      coordinationIdle: true,
      reconciliation: [{ id: 'launch:1', issue: 1, startedAt: 2000 }],
      state: { ...initial.state, admissions: [{ issue: 1, base: 'a'.repeat(40), context: '' }] },
    };
    const board = await liveBoard({ scopeId: 'recovery-activity', initial: input });
    const app = factoryServer(board);
    try {
      const activity = (await app.inject('/api/v2/board')).json<FactoryV2Snapshot>().meta.activity;
      expect(activity?.items).toContainEqual({
        id: 'launch:1',
        category: 'recovering',
        lifecycle: 'current',
        issue: 1,
        pullRequest: null,
        startedAt: '1970-01-01T00:00:02.000Z',
        reason: 'Establishing managed launch or resume outcome',
      });
      await board.publish({ ...input, reconciliation: [] });
      expect(board.snapshot().meta.activity?.items).toEqual([]);
      expect(board.snapshot().meta.activity?.uncertainty.length).toBeGreaterThan(0);
      const { parkedSnapshot, pullObservation } = await import('./fixtures/v2.js');
      const retained = parkedSnapshot(pullObservation(20), false).jobs[0];
      if (retained.kind !== 'job' || retained.execution.kind !== 'found')
        throw new Error('Missing managed job fixture');
      const known = {
        ...retained,
        resume: undefined,
        execution: { ...retained.execution, status: 'running' },
        delivery: {
          stage: 'implementation' as const,
          commit: retained.intent.base,
          ready: false,
          landed: false,
          active: true,
        },
      };
      await board.publish({ ...input, reconciliation: [], jobs: [known] });
      expect(board.snapshot().meta.activity?.items).toEqual([
        expect.objectContaining({ category: 'implementing', issue: 1 }),
      ]);
      await board.publish({
        ...input,
        reconciliation: [],
        jobs: [
          {
            ...known,
            execution: { ...known.execution, status: 'completed' },
            delivery: { ...known.delivery, active: false, ready: true },
          },
        ],
      });
      expect(board.snapshot().meta.activity?.items).toEqual([]);
      expect(board.snapshot().meta.activity?.uncertainty).toEqual([]);
    } finally {
      await app.close();
    }
  }
);

it(
  'classifies known delivery reconciliation and restack responsibility without counting queued or manual recovery',
  drivingAdapterUnitTests,
  async () => {
    const board = await liveBoard({
      scopeId: 'recovery-classification',
      initial: {
        ...initial,
        coordinationIdle: true,
        reconciliation: [{ id: 'resume-review', issue: 1, startedAt: 2000, stage: 'review' }],
        recoveries: [
          {
            issue: 2,
            pr: 'https://github.com/rafaeltab/wallpaperdb/pull/20',
            active: true,
            bindingAvailable: true,
            phase: 'resolving',
            progress: 'Resolving restack',
          },
          {
            issue: 3,
            pr: 'https://github.com/rafaeltab/wallpaperdb/pull/30',
            active: false,
            phase: 'waiting-capacity',
            progress: 'Queued',
          },
          {
            issue: 4,
            pr: 'https://github.com/rafaeltab/wallpaperdb/pull/40',
            active: false,
            phase: 'manual-recovery',
            progress: 'Manual intervention',
          },
        ],
      },
    });
    expect(board.snapshot().meta.activity?.items).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          category: 'reviewing',
          issue: 1,
          startedAt: '1970-01-01T00:00:02.000Z',
        }),
        expect.objectContaining({
          category: 'restacking',
          issue: 2,
          pullRequest: 20,
          startedAt: null,
        }),
      ])
    );
    expect(board.snapshot().meta.activity?.items).toHaveLength(2);
  }
);

it.each(['manual-recovery', undefined] as const)(
  'retains recovery-only uncertainty alongside an empty live restack list: %s',
  drivingAdapterUnitTests,
  async (phase) => {
    const input: ScheduleSnapshot = {
      ...initial,
      coordinationIdle: true,
      planningActivity: {},
      planningDiscovery: { current: [], outcome: 'unknown' },
      planningVerification: null,
      restackActivities: [],
      recoveries: [
        {
          issue: 99,
          pr: 'https://github.com/rafaeltab/wallpaperdb/pull/999',
          phase,
          active: false,
          progress: 'Publication boundary requires manual recovery',
        },
      ],
    };
    const board = await liveBoard({ scopeId: `recovery-only-${phase}`, initial: input });
    try {
      expect(board.snapshot().meta.activity?.items).toEqual([]);
      const expected =
        phase === 'manual-recovery'
          ? { uncertainty: [], unresolved: [99] }
          : { uncertainty: ['Managed execution or wait coverage is incomplete.'], unresolved: [] };
      expect(board.snapshot().meta.activity).toMatchObject(expected);
      await board.publish({ ...input, state: { ...input.state, recovering: [99] } });
      expect(board.snapshot().meta.activity).toMatchObject(expected);
      await board.publish({
        ...input,
        restackActivities: [
          {
            issue: 99,
            pr: 'https://github.com/rafaeltab/wallpaperdb/pull/999',
            phase: 'complete',
            active: false,
            progress: 'Verified complete',
          },
        ],
      });
      expect(board.snapshot().meta.activity).toMatchObject({ uncertainty: [], unresolved: [] });
      expect(board.snapshot().meta.activity?.items).toEqual([]);
    } finally {
      board.close();
    }
  }
);

it(
  'keeps live restack retirement authoritative while launch reconciliation is active',
  drivingAdapterUnitTests,
  async () => {
    const recovery = {
      issue: 2,
      pr: 'https://github.com/rafaeltab/wallpaperdb/pull/20',
      phase: 'resolving' as const,
      active: true,
      bindingAvailable: true,
      progress: 'Resolving restack',
      startedAt: 2000,
    };
    const input: ScheduleSnapshot = {
      ...initial,
      coordinationIdle: true,
      reconciliation: [{ id: 'launch:1', issue: 1, startedAt: 1000 }],
      recoveries: [recovery],
      restackActivities: [],
    };
    const board = await liveBoard({ scopeId: 'reconciliation-live-restack', initial: input });
    try {
      expect(board.snapshot().meta.activity?.items).toEqual([
        expect.objectContaining({ category: 'recovering', issue: 1 }),
      ]);
      await board.publish({ ...input, restackActivities: [recovery] });
      const items = board.snapshot().meta.activity?.items;
      expect(items).toHaveLength(2);
      expect(items).toContainEqual(
        expect.objectContaining({
          category: 'restacking',
          issue: 2,
          pullRequest: 20,
          startedAt: '1970-01-01T00:00:02.000Z',
        })
      );
    } finally {
      board.close();
    }
  }
);

it(
  'leaves failed CI on a factory-managed comparison to the factory',
  drivingAdapterUnitTests,
  async () => {
    const { pullObservation } = await import('./fixtures/v2.js');
    const pr = pullObservation(42, { ci: 'FAILURE' });
    const old = 'c'.repeat(40);
    const board = await liveBoard({
      scopeId: 'managed-ci-failure',
      initial: {
        ...initial,
        state: {
          ...initial.state,
          actions: [
            {
              state: 'published',
              action: {
                id: 'rebase-42',
                kind: 'rebase',
                reason: 'Move to main',
                dependsOn: [],
                topic: { kind: 'pr', pr: 42, head: old },
                destination: { kind: 'branch', branch: pr.baseBranch },
              },
              result: {
                kind: 'published-pr',
                pr: 42,
                url: pr.url,
                head: pr.head,
                rebase: {
                  branch: pr.headBranch,
                  previousHead: old,
                  previousTarget: 'old-base',
                  target: pr.baseBranch,
                  onto: pr.base,
                  previousChecks: [],
                },
              },
            },
          ],
        },
        observations: {
          state: 'current',
          stale: false,
          observedAt: 2000,
          facts: { issues: [], pullRequests: [pr] },
        },
      },
    });
    expect(board.snapshot().entities.items['item:pr:rafaeltab/wallpaperdb/42']).toMatchObject({
      status: { code: 'ci-failed' },
      attention: { state: 'none' },
    });
  }
);

it.each([
  { scenario: 'a draft', overrides: { draft: true, ci: 'SUCCESS' as const }, code: 'draft' },
  { scenario: 'an open', overrides: { ci: 'SUCCESS' as const }, code: 'open' },
  { scenario: 'an open unchecked', overrides: {}, code: 'open' },
])(
  'reports $scenario pull request without outstanding work by its GitHub state',
  drivingAdapterUnitTests,
  async ({ overrides, code }) => {
    const { pullObservation } = await import('./fixtures/v2.js');
    const board = await liveBoard({
      scopeId: 'open-pull-status',
      initial: {
        ...initial,
        observations: {
          state: 'current',
          stale: false,
          observedAt: 2000,
          facts: { issues: [], pullRequests: [pullObservation(42, overrides)] },
        },
      },
    });
    expect(board.snapshot().entities.items['item:pr:rafaeltab/wallpaperdb/42']).toMatchObject({
      status: { code, label: code, active: false },
      attention: { state: 'none' },
    });
  }
);

it('keeps a pull request without collected metadata unknown', drivingAdapterUnitTests, async () => {
  const { pullObservation } = await import('./fixtures/v2.js');
  const board = await liveBoard({
    scopeId: 'pull-without-metadata',
    initial: {
      ...initial,
      observations: {
        state: 'current',
        stale: false,
        observedAt: 2000,
        facts: { issues: [], pullRequests: [pullObservation(42, { title: undefined })] },
      },
    },
  });
  expect(board.snapshot().entities.items['item:pr:rafaeltab/wallpaperdb/42']).toMatchObject({
    status: { code: 'unknown' },
    attention: { state: 'unknown' },
  });
});

it(
  'asks a person to resolve a conflicted pull request nobody is working on',
  drivingAdapterUnitTests,
  async () => {
    const { pullObservation } = await import('./fixtures/v2.js');
    const board = await liveBoard({
      scopeId: 'conflict-attention',
      initial: {
        ...initial,
        observations: {
          state: 'current',
          stale: false,
          observedAt: 2000,
          facts: {
            issues: [],
            pullRequests: [pullObservation(42, { mergeability: 'CONFLICTING' })],
          },
        },
      },
    });
    expect(board.snapshot().entities.items['item:pr:rafaeltab/wallpaperdb/42']).toMatchObject({
      status: { code: 'conflict' },
      attention: { state: 'required', reasons: [{ code: 'conflict' }] },
    });
  }
);

it(
  'distinguishes empty current checks from old-head runs after a clean rebase',
  drivingAdapterUnitTests,
  async () => {
    const { pullObservation } = await import('./fixtures/v2.js');
    const pr = pullObservation(42, {
      ci: 'PENDING',
      review: 'REVIEW_REQUIRED',
      checkRuns: [],
    });
    const old = 'c'.repeat(40);
    const input: ScheduleSnapshot = {
      ...initial,
      state: {
        ...initial.state,
        actions: [
          {
            state: 'published',
            action: {
              id: 'rebase-42',
              kind: 'rebase',
              reason: 'Move to main',
              dependsOn: [],
              topic: { kind: 'pr', pr: 42, head: old },
              destination: { kind: 'branch', branch: pr.baseBranch },
            },
            result: {
              kind: 'published-pr',
              pr: 42,
              url: pr.url,
              head: pr.head,
              rebase: {
                branch: pr.headBranch,
                previousHead: old,
                previousTarget: 'old-base',
                target: pr.baseBranch,
                onto: pr.base,
                previousChecks: [],
              },
            },
          },
        ],
      },
      observations: {
        state: 'current',
        stale: false,
        observedAt: 2000,
        facts: { issues: [], pullRequests: [pr] },
      },
    };
    const board = await liveBoard({ scopeId: 'published-rebase-current-ci', initial: input });
    const app = factoryServer(board);
    try {
      const snapshot = (await app.inject('/api/v2/board')).json<FactoryV2Snapshot>();
      expect(snapshot.entities.items['item:pr:rafaeltab/wallpaperdb/42'].status.code).toBe(
        'ci-running'
      );
      expect(snapshot.entities.pullRequests['pr:rafaeltab/wallpaperdb/42'].checks).toMatchObject({
        state: 'known',
        value: { state: 'pending', groups: [] },
      });
      await board.publish({
        ...input,
        observations: {
          ...input.observations,
          observedAt: 3000,
          facts: {
            issues: [],
            pullRequests: [
              {
                ...pr,
                checkRuns: [
                  {
                    id: 'old-build',
                    name: 'Build',
                    state: 'passed',
                    head: old,
                    url: null,
                    startedAt: null,
                    completedAt: null,
                  },
                ],
              },
            ],
          },
        },
      });
      expect(
        board.snapshot().entities.pullRequests['pr:rafaeltab/wallpaperdb/42'].checks
      ).toMatchObject({
        state: 'known',
        value: { state: 'unknown', groups: [{ id: 'old-build', state: 'passed' }] },
      });
    } finally {
      await app.close();
    }
  }
);

it.each([
  'Provider usage limit reached. Resets at 2026-12-08T03:00:00.000Z. Held until T3 or a maintainer resumes the owning thread.',
  'Provider usage limit reached. Held until T3 or a maintainer resumes the owning thread.',
])('shows a provider-limited job and card: %s', drivingAdapterUnitTests, async (progress) => {
  const { stoppedImplementationSnapshot } = await import('./fixtures/v2.js');
  const input = { ...stoppedImplementationSnapshot(2) };
  const source = input.jobs[0];
  if (source.kind !== 'job' || source.execution.kind !== 'found') throw new Error('Missing job');
  input.jobs = [
    {
      ...source,
      retry: undefined,
      execution: { ...source.execution, status: 'failed' },
      delivery: {
        stage: 'implementation',
        activity: 'provider-limited',
        active: true,
        progress,
        commit: source.intent.base,
        ready: false,
        landed: false,
      },
    },
  ];
  const board = await liveBoard({ scopeId: 'provider-limited', initial: input });
  try {
    const { entities, meta } = board.snapshot();
    const job = Object.values(entities.jobs)[0];
    expect(job).toMatchObject({ activity: 'provider-limited', progress, occupiesCapacity: true });
    // Held by a provider limit, not stopped work awaiting reconciliation.
    expect(meta.activity?.unresolved).toEqual([]);
    expect(
      Object.values(entities.items).find((item) => item.jobIds.includes(job.id))?.status
    ).toMatchObject({ code: 'provider-limited', label: 'provider limited', active: true });
  } finally {
    board.close();
  }
});
