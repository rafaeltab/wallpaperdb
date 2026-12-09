import { Effect, Layer, Option } from 'effect';
import { expect, it } from 'vitest';
import {
  Execution,
  Issues,
  Job,
  JobLive,
  JobStore,
  type Status,
  Time,
  Unavailable,
} from '../src/capabilities/job/index.js';
import {
  type AutomaticDeadlineFailure,
  IPlanner,
  JobPool,
  Plan,
  type PlanningInput,
  type PlanningNotice,
  PlanningSafety,
  PlanningSafetyLive,
  type PlanningSafetySnapshot,
  type PlanningSafetyState,
  PlanningSafetyStore,
  PlanningSource,
  type ScheduleState,
  ScheduleStore,
  Scheduler,
  SchedulerLive,
} from '../src/capabilities/plan/index.js';
import { ManagedRebase } from '../src/capabilities/rebase/index.js';
import { controlledScheduleStore } from './fixtures/schedule-store.js';
import { controlledStore } from './fixtures/store.js';
import { capabilityTests } from './helpers/tags.js';

const base = 'a'.repeat(40);
const head = 'b'.repeat(40);
const nextHead = 'c'.repeat(40);

function makeFailure(attemptId: string, failedAt: number): AutomaticDeadlineFailure {
  return {
    attemptId,
    code: 'model-deadline',
    message: 'Planner timed out',
    attemptStartedAt: failedAt - 60_000,
    modelHandedOffAt: failedAt - 50_000,
    deadline: failedAt,
    failedAt,
    attemptElapsedMs: 60_000,
    modelElapsedMs: 50_000,
    threadId: `thread-${attemptId}`,
    runId: `run-${attemptId}`,
  };
}

function controlledSafetyStore(initial?: { schedule?: ScheduleState; conflictNext?: number }) {
  let state: PlanningSafetyState = {
    version: 0,
    consecutiveModelDeadlineFailures: 0,
    currentNoticeId: null,
  };
  let schedule: ScheduleState = initial?.schedule ?? {
    revision: 0,
    concurrency: 1,
    allowance: 1,
    paused: false,
    admissions: [],
  };
  const notices = new Map<string, PlanningNotice>();
  const recordedFailures = new Set<string>();
  const recordedSuccesses = new Set<string>();
  let remainingConflicts = initial?.conflictNext ?? 0;

  const store: PlanningSafetyStore = {
    read: (attemptId) =>
      Effect.sync(() => {
        const all = [...notices.values()];
        const pending = all.filter((notice) => notice.acknowledgedAt === null);
        const acknowledged = all.filter((notice) => notice.acknowledgedAt !== null);
        const currentNotice = state.currentNoticeId
          ? (notices.get(state.currentNoticeId) ?? null)
          : null;
        return {
          state,
          schedule,
          currentNotice,
          displayedNotice: pending[0] ?? acknowledged.at(-1) ?? null,
          pendingNoticeCount: pending.length,
          failureRecorded: attemptId ? recordedFailures.has(attemptId) : false,
          successRecorded: attemptId ? recordedSuccesses.has(attemptId) : false,
        } satisfies PlanningSafetySnapshot;
      }),
    commit: (update) =>
      Effect.sync(() => {
        if (remainingConflicts > 0) {
          remainingConflicts--;
          return 'conflict' as const;
        }
        if (
          update.expectedVersion !== state.version ||
          update.expectedScheduleRevision !== schedule.revision
        )
          return 'conflict' as const;
        if (update.notice) {
          const existing = notices.get(update.notice.id);
          if ((existing?.version ?? undefined) !== update.expectedNoticeVersion)
            return 'conflict' as const;
          notices.set(update.notice.id, update.notice);
        }
        if (update.failure) recordedFailures.add(update.failure.attemptId);
        if (update.acceptedAttemptId) recordedSuccesses.add(update.acceptedAttemptId);
        state = update.state;
        if (update.schedule) schedule = update.schedule;
        return 'saved' as const;
      }),
  };
  return {
    store,
    setConflicts(count: number) {
      remainingConflicts = count;
    },
  };
}

function emptyPlanningInput(): PlanningInput {
  return {
    issues: [],
    job: { kind: 'empty' },
    jobs: [],
    capacity: { concurrency: 1, admission: 1 },
  };
}

it(
  'tracks automatic deadline failure streaks, pauses on third failure, requires acknowledgement to resume, and resets on acceptance',
  capabilityTests,
  async () => {
    let now = 1000;
    const harness = controlledSafetyStore({ conflictNext: 1 });
    const layer = PlanningSafetyLive.pipe(
      Layer.provide(Layer.succeed(PlanningSafetyStore, harness.store)),
      Layer.provide(Layer.succeed(Time, { now: () => Effect.succeed(now) }))
    );

    const run = <A, E>(effect: Effect.Effect<A, E, PlanningSafety>) =>
      Effect.runPromise(Effect.provide(effect, layer));

    expect(await run(Effect.flatMap(PlanningSafety, (s) => s.mayLaunch()))).toBe(true);

    // First failure (retried across 1 conflict), then idempotent replay.
    await run(Effect.flatMap(PlanningSafety, (s) => s.failed(makeFailure('a1', 1000))));
    await run(Effect.flatMap(PlanningSafety, (s) => s.failed(makeFailure('a1', 1000))));
    let current = await run(Effect.flatMap(PlanningSafety, (s) => s.status()));
    expect(current.planning.consecutiveModelDeadlineFailures).toBe(1);
    expect(current.planning.pendingNoticeCount).toBe(1);
    expect(current.schedule.paused).toBe(false);

    // Acceptance before exhaustion resets streak and clears current notice id (retried across conflict).
    harness.setConflicts(1);
    await run(Effect.flatMap(PlanningSafety, (s) => s.accepted('ok-1')));
    await run(Effect.flatMap(PlanningSafety, (s) => s.accepted('ok-1')));
    current = await run(Effect.flatMap(PlanningSafety, (s) => s.status()));
    expect(current.planning.consecutiveModelDeadlineFailures).toBe(0);

    // Three consecutive failures pause admissions and create a 3-failure notice.
    await run(Effect.flatMap(PlanningSafety, (s) => s.failed(makeFailure('b1', 2000))));
    await run(Effect.flatMap(PlanningSafety, (s) => s.failed(makeFailure('b2', 3000))));
    await run(Effect.flatMap(PlanningSafety, (s) => s.failed(makeFailure('b3', 4000))));
    current = await run(Effect.flatMap(PlanningSafety, (s) => s.status()));
    expect(current.planning.consecutiveModelDeadlineFailures).toBe(3);
    expect(current.schedule.paused).toBe(true);
    expect(current.planning.notice?.id).toBe('a1');
    expect(await run(Effect.flatMap(PlanningSafety, (s) => s.mayLaunch()))).toBe(false);

    // Fourth failure is rejected with Unavailable.
    await expect(
      run(Effect.flatMap(PlanningSafety, (s) => s.failed(makeFailure('b4', 5000))))
    ).rejects.toThrow();

    // Acceptance while exhausted keeps streak at 3.
    await run(Effect.flatMap(PlanningSafety, (s) => s.accepted('ok-while-exhausted')));
    current = await run(Effect.flatMap(PlanningSafety, (s) => s.status()));
    expect(current.planning.consecutiveModelDeadlineFailures).toBe(3);

    // Configure with stale revision returns conflict; unpaused returns acknowledgement-required.
    expect(
      await run(
        Effect.flatMap(PlanningSafety, (s) =>
          s.configure({ revision: 999, concurrency: 2, allowance: 2, paused: true })
        )
      )
    ).toBe('conflict');
    expect(
      await run(
        Effect.flatMap(PlanningSafety, (s) =>
          s.configure({
            revision: current.schedule.revision,
            concurrency: 2,
            allowance: 2,
            paused: false,
          })
        )
      )
    ).toBe('acknowledgement-required');

    // Editing limits while staying paused succeeds, and conflict on commit maps to 'conflict'.
    harness.setConflicts(1);
    expect(
      await run(
        Effect.flatMap(PlanningSafety, (s) =>
          s.configure({
            revision: current.schedule.revision,
            concurrency: 2,
            allowance: 2,
            paused: true,
          })
        )
      )
    ).toBe('conflict');
    expect(
      await run(
        Effect.flatMap(PlanningSafety, (s) =>
          s.configure({
            revision: current.schedule.revision,
            concurrency: 2,
            allowance: 2,
            paused: true,
          })
        )
      )
    ).toBe('saved');

    // Acknowledge stale notice returns stale; acknowledge pending notices in order.
    expect(
      await run(Effect.flatMap(PlanningSafety, (s) => s.acknowledge({ id: 'wrong', version: 1 })))
    ).toBe('stale');

    now = 6000;
    harness.setConflicts(1);
    expect(
      await run(Effect.flatMap(PlanningSafety, (s) => s.acknowledge({ id: 'a1', version: 1 })))
    ).toBe('saved');
    current = await run(Effect.flatMap(PlanningSafety, (s) => s.status()));
    const secondNotice = current.planning.notice;
    expect(secondNotice?.id).toBe('b1');
    expect(secondNotice?.failures).toHaveLength(3);
    if (!secondNotice) throw new Error('Expected second notice');
    expect(
      await run(
        Effect.flatMap(PlanningSafety, (s) =>
          s.acknowledge({ id: secondNotice.id, version: secondNotice.version })
        )
      )
    ).toBe('saved');
    // Re-acknowledging an already acknowledged notice returns stale.
    expect(
      await run(
        Effect.flatMap(PlanningSafety, (s) =>
          s.acknowledge({ id: secondNotice.id, version: secondNotice.version + 1 })
        )
      )
    ).toBe('stale');

    // Resuming after acknowledgement clears streak and allows launching again.
    current = await run(Effect.flatMap(PlanningSafety, (s) => s.status()));
    expect(
      await run(
        Effect.flatMap(PlanningSafety, (s) =>
          s.configure({
            revision: current.schedule.revision,
            concurrency: 2,
            allowance: 2,
            paused: false,
          })
        )
      )
    ).toBe('saved');
    current = await run(Effect.flatMap(PlanningSafety, (s) => s.status()));
    expect(current.planning.consecutiveModelDeadlineFailures).toBe(0);
    expect(current.schedule.paused).toBe(false);
    expect(await run(Effect.flatMap(PlanningSafety, (s) => s.mayLaunch()))).toBe(true);
  }
);

it(
  'handles scheduler retry validation, claim release, retired planning cycle clearing, and rebase stack registration',
  capabilityTests,
  async () => {
    const schedule = controlledScheduleStore();
    await Effect.runPromise(
      schedule.save({
        revision: 0,
        concurrency: 1,
        allowance: 2,
        paused: false,
        admissions: [{ issue: 7, base, context: 'Implement #7' }],
      })
    );
    const retryCommand = {
      jobId: 'job-7',
      index: 0,
      attempt: 1,
      runId: 'run-1',
      threadId: 'thread-7',
      revision: 0,
      base,
    };
    const failedJobStatus: Extract<Status, { kind: 'job' }> = {
      kind: 'job',
      intent: {
        id: 'job-7',
        issue: 7,
        issueUrl: 'https://github.com/rafaeltab/wallpaperdb/issues/7',
        base,
        context: 'Implement #7',
        branch: 'feat/7',
        createdAt: 100,
        expectedStage: 'implementation',
      },
      controlRevision: 0,
      stageIndex: 0,
      elapsedMs: 100,
      execution: {
        kind: 'found',
        threadId: 'thread-7',
        status: 'failed',
        run: { id: 'run-1', ordinal: 1 },
        worktree: '/tmp/wt',
        branch: 'feat/7',
        model: 'test-model',
      },
      retry: {
        index: 0,
        attempt: 1,
        runId: 'run-1',
        threadId: 'thread-7',
        revision: 0,
        base,
      },
    };

    let currentStatus: Extract<Status, { kind: 'job' }> = failedJobStatus;
    let retryBehavior: 'launchNotSent' | 'rejected' | 'resolved' = 'launchNotSent';
    const registeredStacks: unknown[] = [];

    const job: Job = {
      status: () => Effect.succeed(currentStatus),
      start: () => Effect.succeed({ kind: 'rejected' as const }),
      readPublication: () => Effect.succeed(undefined),
      resume: () => Effect.succeed({ kind: 'rejected' as const }),
      retry: () => {
        if (retryBehavior === 'launchNotSent') {
          return Effect.fail(
            new Unavailable({ operation: 'retry', cause: 'preflight', launchNotSent: true })
          );
        }
        if (retryBehavior === 'rejected') return Effect.succeed({ kind: 'rejected' as const });
        currentStatus = {
          ...failedJobStatus,
          execution: {
            kind: 'found',
            threadId: 'thread-7-retry',
            status: 'running',
            run: { id: 'run-2', ordinal: 2 },
            worktree: '/tmp/wt-2',
            branch: 'feat/7',
            model: 'test-model',
          },
          retry: undefined,
        };
        return Effect.succeed(currentStatus);
      },
      cancel: () => Effect.succeed({ kind: 'rejected' as const }),
    };

    const safety = controlledSafetyStore({
      schedule: await Effect.runPromise(schedule.read()),
    });
    const safetyLayer = PlanningSafetyLive.pipe(
      Layer.provide(Layer.succeed(PlanningSafetyStore, safety.store)),
      Layer.provide(Layer.succeed(Time, { now: () => Effect.succeed(1000) }))
    );

    const layer = SchedulerLive.pipe(
      Layer.provide(Layer.succeed(ScheduleStore, schedule)),
      Layer.provide(Layer.succeed(JobPool, { job: () => Effect.succeed(job) })),
      Layer.provide(
        Layer.succeed(PlanningSource, {
          verify: () => Effect.succeed(undefined),
          read: () => Effect.succeed(emptyPlanningInput()),
        })
      ),
      Layer.provide(
        Layer.succeed(Plan, {
          verification: () => Effect.succeed(null),
          preview: () =>
            Effect.fail(new Unavailable({ operation: 'preview', cause: 'planner-retired' })),
        })
      ),
      Layer.provide(
        Layer.succeed(Issues, {
          pullRequest: () => Effect.succeed({ kind: 'absent' as const }),
          inspect: () => Effect.fail(new Unavailable({ operation: 'inspect', cause: 'unused' })),
          registerStack: (stack) =>
            Effect.sync(() => {
              registeredStacks.push(stack);
              return 'registered' as const;
            }),
        })
      ),
      Layer.provide(
        Layer.succeed(IPlanner, {
          propose: () => Effect.fail(new Unavailable({ operation: 'propose', cause: 'unused' })),
          ownership: () => Effect.succeed({ requestId: 'req-1', revision: 1, retired: true }),
        })
      ),
      Layer.provide(
        Layer.succeed(ManagedRebase, {
          advance: () =>
            Effect.succeed({
              kind: 'published' as const,
              result: {
                pr: 20,
                url: 'https://github.com/rafaeltab/wallpaperdb/pull/20',
                head: nextHead,
                branch: 'feat/20',
                previousTarget: 'main',
                target: 'feat/10',
                previousHead: head,
                onto: base,
                previousChecks: [],
              },
            }),
        })
      ),
      Layer.provide(safetyLayer),
      Layer.provide(Layer.succeed(Time, { now: () => Effect.succeed(1000) }))
    );

    const run = <A, E>(effect: Effect.Effect<A, E, Scheduler>) =>
      Effect.runPromise(Effect.provide(effect, layer));

    // Wrong revision is rejected.
    expect(await run(Effect.flatMap(Scheduler, (s) => s.retry(retryCommand, 999)))).toEqual({
      kind: 'rejected',
    });

    // launchNotSent error releases the resume claim.
    await expect(run(Effect.flatMap(Scheduler, (s) => s.retry(retryCommand, 0)))).rejects.toThrow();
    expect((await Effect.runPromise(schedule.read())).resuming).toEqual([]);

    // Rejected retry releases the resume claim.
    retryBehavior = 'rejected';
    const revAfterError = (await Effect.runPromise(schedule.read())).revision;
    expect(
      await run(Effect.flatMap(Scheduler, (s) => s.retry(retryCommand, revAfterError)))
    ).toEqual({ kind: 'rejected' });
    expect((await Effect.runPromise(schedule.read())).resuming).toEqual([]);

    // Resolved retry on a fresh retry thread releases the resume claim.
    retryBehavior = 'resolved';
    const revBeforeSuccess = (await Effect.runPromise(schedule.read())).revision;
    const retried = await run(
      Effect.flatMap(Scheduler, (s) => s.retry(retryCommand, revBeforeSuccess))
    );
    expect(retried.kind).toBe('job');
    expect((await Effect.runPromise(schedule.read())).resuming).toEqual([]);

    // Tick with a queued PR-destination rebase registers the stack and clears a retired planning cycle on preview failure.
    const currentSchedule = await Effect.runPromise(schedule.read());
    await Effect.runPromise(
      schedule.save({
        ...currentSchedule,
        revision: currentSchedule.revision + 1,
        admissions: [],
        cycle: {
          requestId: 'req-1',
          startedAt: 900,
          concurrency: 1,
          allowance: 2,
        },
        actions: [
          {
            state: 'queued',
            action: {
              id: 'rebase-20',
              kind: 'rebase',
              reason: 'Stack PR #20 onto PR #10',
              dependsOn: [],
              topic: { kind: 'pr', pr: 20, head },
              destination: { kind: 'pr', pr: 10, head: base },
            },
          },
        ],
      })
    );
    await expect(run(Effect.flatMap(Scheduler, (s) => s.tick(base)))).rejects.toThrow();
    expect(registeredStacks).toEqual([
      {
        parent: { pr: 10, branch: 'feat/10' },
        topic: { pr: 20, branch: 'feat/20', head: nextHead },
      },
    ]);
    expect((await Effect.runPromise(schedule.read())).cycle).toBeUndefined();
  }
);

it(
  'clears stale dependency-handback delivery when control is cancelled or revision advances',
  capabilityTests,
  async () => {
    const store = controlledStore();
    const intent = {
      id: 'job-handback',
      issue: 11,
      issueUrl: 'https://github.com/rafaeltab/wallpaperdb/issues/11',
      base,
      context: 'Scope',
      branch: 'feat/11',
      createdAt: 100,
      expectedStage: 'implementation' as const,
    };
    await Effect.runPromise(store.reserve(intent));
    await Effect.runPromise(store.claimLaunch());
    await Effect.runPromise(
      store.saveStage({
        index: 0,
        stage: 'implementation',
        threadId: 'thread-11',
        commit: base,
        previousRunId: null,
        handback: ['9'],
      })
    );
    await Effect.runPromise(
      store.saveControl({
        revision: 0,
        cancelled: false,
        claimed: [0],
      })
    );
    await Effect.runPromise(
      store.saveControl({
        revision: 1,
        cancelled: false,
        claimed: [0],
      })
    );

    const execution: Execution = {
      launch: () => Effect.die('unused'),
      sendStage: () => Effect.die('unused'),
      inspectStage: () =>
        Effect.succeed({
          runId: 'run-1',
          ordinal: 1,
          commit: base,
          accepted: true,
          idle: true,
          worktreeClean: true,
          dependencies: ['9'],
          stageIndex: 0,
        }),
      observe: () =>
        Effect.succeed({
          kind: 'found' as const,
          threadId: 'thread-11',
          status: 'idle',
          run: { id: 'run-1', ordinal: 1 },
          worktree: '/tmp/wt-11',
          branch: 'feat/11',
          model: 'test-model',
        }),
      interrupt: () => Effect.void,
      isIdle: () => Effect.succeed(true),
    };

    let postVerifyReads = 0;
    let mutateOnSecondPostVerify: 'none' | 'advance' | 'cancel' = 'none';
    const wrappedStore: JobStore = {
      ...store,
      readControl: () =>
        Effect.gen(function* () {
          const current = yield* store.readControl();
          if (mutateOnSecondPostVerify !== 'none') {
            postVerifyReads++;
            if (postVerifyReads === 2) {
              const mode = mutateOnSecondPostVerify;
              mutateOnSecondPostVerify = 'none';
              const next = {
                ...current,
                revision: current.revision + 1,
                cancelled: mode === 'cancel' ? true : current.cancelled,
              };
              yield* store.saveControl(next);
              return next;
            }
          }
          return current;
        }),
    };

    const issues: Issues = {
      pullRequest: () => Effect.succeed({ kind: 'absent' as const }),
      inspect: () => Effect.fail(new Unavailable({ operation: 'inspect', cause: 'unused' })),
      validateDependencies: () => Effect.succeed('valid' as const),
      verifyHandback: () =>
        Effect.sync(() => {
          postVerifyReads = 0;
          mutateOnSecondPostVerify = 'advance';
          return true;
        }),
    };

    const layer = JobLive.pipe(
      Layer.provide(Layer.succeed(JobStore, wrappedStore)),
      Layer.provide(Layer.succeed(Execution, execution)),
      Layer.provide(Layer.succeed(Issues, issues)),
      Layer.provide(Layer.succeed(Time, { now: () => Effect.succeed(1000) }))
    );

    const superseded = await Effect.runPromise(
      Effect.provide(
        Effect.flatMap(Job, (j) => j.status()),
        layer
      )
    );
    expect(superseded.kind).toBe('job');
    if (superseded.kind === 'job') {
      expect(superseded.delivery?.activity).toBe('continuation-pending');
      expect(superseded.delivery?.active).toBe(true);
    }

    // Now cancel between handback verification and final status snapshot.
    const issuesCancel: Issues = {
      ...issues,
      verifyHandback: () =>
        Effect.sync(() => {
          postVerifyReads = 0;
          mutateOnSecondPostVerify = 'cancel';
          return true;
        }),
    };
    const cancelLayer = JobLive.pipe(
      Layer.provide(Layer.succeed(JobStore, wrappedStore)),
      Layer.provide(Layer.succeed(Execution, execution)),
      Layer.provide(Layer.succeed(Issues, issuesCancel)),
      Layer.provide(Layer.succeed(Time, { now: () => Effect.succeed(1000) }))
    );
    const cancelled = await Effect.runPromise(
      Effect.provide(
        Effect.flatMap(Job, (j) => j.status()),
        cancelLayer
      )
    );
    expect(cancelled.kind).toBe('job');
    if (cancelled.kind === 'job') {
      expect(cancelled.delivery?.activity).toBe('cancelled');
      expect(cancelled.delivery?.active).toBe(false);
    }
  }
);

it(
  'retries saving admission removal on CAS conflict when a managed-base retained start is rejected',
  capabilityTests,
  async () => {
    const inner = controlledScheduleStore();
    await Effect.runPromise(
      inner.save({
        revision: 0,
        concurrency: 1,
        allowance: 1,
        paused: false,
        admissions: [
          {
            issue: 12,
            base: head,
            prBase: 'feat/10',
            context: 'Implement #12',
          },
          {
            issue: 15,
            base,
            prBase: 'feat/10',
            context: 'Implement #15 on previous rebase head',
          },
          {
            issue: 13,
            base,
            context: 'Ordinary retained admission #13',
          },
          {
            issue: 14,
            base,
            context: 'Occupied retained admission #14',
          },
        ],
        actions: [
          {
            state: 'published',
            action: {
              id: 'rebase-10',
              kind: 'rebase',
              reason: 'Rebase #10',
              dependsOn: [],
              topic: { kind: 'pr', pr: 10, head: base },
              destination: { kind: 'branch', branch: 'main' },
            },
            result: {
              kind: 'published-pr',
              pr: 10,
              url: 'https://github.com/rafaeltab/wallpaperdb/pull/10',
              head,
              rebase: {
                branch: 'feat/10',
                previousTarget: 'main',
                target: 'main',
                previousHead: base,
                onto: base,
                previousChecks: [],
              },
            },
          },
        ],
      })
    );
    let failSaveOnce = true;
    const store: ScheduleStore = {
      ...inner,
      save: (next) =>
        Effect.gen(function* () {
          if (failSaveOnce) {
            failSaveOnce = false;
            return false;
          }
          return yield* inner.save(next);
        }),
      withCycle: (work) => work.pipe(Effect.map(Option.some)),
    };
    const emptyJob: Job = {
      status: () => Effect.succeed({ kind: 'empty' as const }),
      start: (cmd) =>
        Effect.succeed(
          cmd.issue === 14 ? { kind: 'occupied' as const } : { kind: 'rejected' as const }
        ),
      readPublication: () => Effect.succeed(undefined),
      resume: () => Effect.succeed({ kind: 'rejected' as const }),
      retry: () => Effect.succeed({ kind: 'rejected' as const }),
      cancel: () => Effect.succeed({ kind: 'rejected' as const }),
    };
    const safety = controlledSafetyStore({ schedule: await Effect.runPromise(inner.read()) });
    const safetyLayer = PlanningSafetyLive.pipe(
      Layer.provide(Layer.succeed(PlanningSafetyStore, safety.store)),
      Layer.provide(Layer.succeed(Time, { now: () => Effect.succeed(1000) }))
    );
    const layer = SchedulerLive.pipe(
      Layer.provide(Layer.succeed(ScheduleStore, store)),
      Layer.provide(Layer.succeed(JobPool, { job: () => Effect.succeed(emptyJob) })),
      Layer.provide(
        Layer.succeed(PlanningSource, {
          verify: () => Effect.succeed(undefined),
          read: () => Effect.succeed(emptyPlanningInput()),
        })
      ),
      Layer.provide(
        Layer.succeed(Plan, {
          verification: () => Effect.succeed(null),
          preview: () =>
            Effect.succeed({
              kind: 'preview' as const,
              input: emptyPlanningInput(),
              selected: [],
              rejected: [],
              additions: [],
            }),
        })
      ),
      Layer.provide(
        Layer.succeed(Issues, {
          pullRequest: () => Effect.succeed({ kind: 'absent' as const }),
          inspect: () => Effect.fail(new Unavailable({ operation: 'inspect', cause: 'unused' })),
        })
      ),
      Layer.provide(safetyLayer),
      Layer.provide(Layer.succeed(Time, { now: () => Effect.succeed(1000) }))
    );

    const status = await Effect.runPromise(
      Effect.provide(
        Effect.flatMap(Scheduler, (s) => s.tick(base)),
        layer
      )
    );
    expect(status.state.admissions.map((a) => a.issue)).toEqual([13, 14]);

    // Also cover rejected retained start when schedule has no actions array yet.
    const current = await Effect.runPromise(inner.read());
    await Effect.runPromise(
      inner.save({
        ...current,
        revision: current.revision + 1,
        actions: undefined,
      })
    );
    const statusWithoutActions = await Effect.runPromise(
      Effect.provide(
        Effect.flatMap(Scheduler, (s) => s.tick(base)),
        layer
      )
    );
    expect(statusWithoutActions.state.admissions.map((a) => a.issue)).toEqual([13, 14]);
  }
);
