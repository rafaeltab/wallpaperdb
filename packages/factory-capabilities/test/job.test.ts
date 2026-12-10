import { Clock, Effect, Layer } from 'effect';
import { expect, it } from 'vitest';
import {
  Time,
  Job,
  JobLive,
  JobStore,
  Issues,
  Execution,
  Unavailable,
  JobReporting,
  type Intent,
} from '../src/capabilities/job/index.js';
import { controlledStore } from './fixtures/store.js';
import { capabilityTests } from './helpers/tags.js';

it(
  'holds a new implementation when its PR base fails CI during provider preparation',
  capabilityTests,
  async () => {
    const store = controlledStore();
    const base = 'a'.repeat(40);
    const issue = 576;
    const prBase = 'managed-base';
    let passing = true;
    let failDuringPreparation = true;
    let launches = 0;
    const launch = Effect.sync(() => {
      launches++;
      return { kind: 'uncertain' as const };
    });
    const dependencies = Layer.mergeAll(
      Layer.succeed(Time, { now: () => Clock.currentTimeMillis }),
      Layer.succeed(JobStore, store),
      Layer.succeed(Issues, {
        inspect: () =>
          Effect.sync(() => ({
            open: true,
            author: 'rafaeltab',
            labels: ['ready-for-agent'],
            projectStatus: 'Planned',
            blockers: [575],
            blockersReady: passing,
            url: `https://github.com/rafaeltab/wallpaperdb/issues/${issue}`,
            ...(passing && { prerequisite: { base, prBase, pullRequest: 591, evidence: '[]' } }),
          })),
        pullRequest: () => Effect.succeed({ kind: 'absent' as const }),
      }),
      Layer.succeed(Execution, {
        prepareLaunch: () =>
          Effect.sync(() => {
            if (failDuringPreparation) passing = false;
            return launch;
          }),
        launch: () => Effect.die('Expected prepared launch'),
        observe: () => Effect.succeed({ kind: 'absent' as const }),
        interrupt: () => Effect.void,
        inspectStage: () => Effect.succeed(null),
        sendStage: () => Effect.void,
      })
    );
    const start = () =>
      Effect.runPromise(
        Effect.flatMap(Job, (job) =>
          job.start({
            issue,
            actionId: 'implementation',
            base,
            prBase,
            basePullRequest: 591,
            context: '',
          })
        ).pipe(Effect.provide(JobLive.pipe(Layer.provide(dependencies))))
      );
    expect(await start()).toEqual({ kind: 'occupied', launchDeferred: true });
    expect(launches).toBe(0);
    expect(await Effect.runPromise(store.read())).toBeNull();
    expect(await Effect.runPromise(store.launchClaim())).toBe('unclaimed');

    passing = true;
    failDuringPreparation = false;
    expect((await start()).kind).toBe('job');
    expect(launches).toBe(1);
    expect(await Effect.runPromise(store.launchClaim())).toBe('claimed');
  }
);

async function freshRetryWithPreparedLaunch() {
  const { ManagedRuntime } = await import('effect');
  const { AgentReconciliationPolicy } = await import('../src/capabilities/job/index.js');
  const store = controlledStore();
  const intent = {
    id: 'retry-owner',
    issue: 723,
    issueUrl: 'https://github.com/rafaeltab/wallpaperdb/issues/723',
    base: 'a'.repeat(40),
    prBase: 'factory/parent',
    actionId: 'original-implementation',
    basePullRequest: 42,
    branch: 'issue-723',
    context: '',
    createdAt: 0,
    expectedStage: 'implementation' as const,
  };
  await Effect.runPromise(store.reserve(intent));
  const stage = {
    stage: 'implementation' as const,
    threadId: 'old-thread',
    commit: intent.base,
  };
  await Effect.runPromise(store.saveStage({ ...stage, index: 0, previousRunId: null }));
  await Effect.runPromise(
    store.saveStage({
      ...stage,
      index: 1,
      previousRunId: 'run-1',
      ordinal: 2,
      resume: true,
      receiptProtocol: 'delivery-v1',
    })
  );
  const preparation: {
    basePassing: boolean;
    work: Effect.Effect<void>;
    projectStatus: string | null;
  } = {
    basePassing: true,
    work: Effect.void,
    projectStatus: 'Planned',
  };
  const launches: Intent[] = [];
  const inspections: unknown[] = [];
  const dependencies = Layer.mergeAll(
    Layer.succeed(JobStore, store),
    Layer.succeed(AgentReconciliationPolicy, { limit: 0 }),
    Layer.succeed(Time, { now: () => Effect.succeed(1000) }),
    Layer.succeed(Issues, {
      pullRequest: () => Effect.succeed({ kind: 'absent' }),
      inspect: (_issue, candidate) =>
        Effect.sync(() => {
          inspections.push(candidate);
          return {
            open: true,
            author: 'rafaeltab',
            labels: ['ready-for-agent'],
            projectStatus: preparation.projectStatus,
            blockers: [1],
            blockersReady: preparation.basePassing,
            url: intent.issueUrl,
            ...(preparation.basePassing && {
              prerequisite: {
                base: intent.base,
                prBase: intent.prBase,
                evidence: '[]',
                pullRequest: 42,
              },
            }),
          };
        }),
    }),
    Layer.succeed(Execution, {
      prepareLaunch: (active) =>
        Effect.as(
          Effect.suspend(() => preparation.work),
          Effect.sync(() => {
            launches.push(active);
            return { kind: 'uncertain' as const };
          })
        ),
      launch: () => Effect.die('Expected prepared launch'),
      sendStage: () => Effect.void,
      interrupt: () => Effect.void,
      observe: (active) =>
        Effect.sync(() =>
          launches.length
            ? { kind: 'absent' as const }
            : {
                kind: 'found' as const,
                threadId: 'old-thread',
                status: 'failed' as const,
                branch: active.branch,
                worktree: '/worker',
                model: 'gpt-6.1-sol',
                run: { id: 'run-2', ordinal: 2 },
              }
        ),
      inspectStage: (_active, request) =>
        Effect.succeed({
          stageIndex: request.index,
          runId: 'run-2',
          ordinal: 2,
          commit: intent.base,
          accepted: false,
          idle: true,
          worktreeClean: true,
        }),
    })
  );
  const runtime = ManagedRuntime.make(JobLive.pipe(Layer.provide(dependencies)));
  return { runtime, store, intent, preparation, launches, inspections };
}

it(
  'holds a fresh retry before recording a restart when its PR base fails during preparation',
  capabilityTests,
  async () => {
    const { runtime, store, intent, preparation, launches } = await freshRetryWithPreparedLaunch();
    preparation.work = Effect.sync(() => {
      preparation.basePassing = false;
    });
    try {
      const job = await runtime.runPromise(Job);
      const status = await runtime.runPromise(job.status());
      if (status.kind !== 'job' || !status.retry) throw new Error('Missing supported fresh retry');
      const command = { ...status.retry, jobId: intent.id };
      expect(await runtime.runPromise(job.retry(command))).toEqual({ kind: 'rejected' });
      expect(launches).toHaveLength(0);
      const control = await runtime.runPromise(store.readControl());
      expect(control.restart).toBeUndefined();
      expect(control.claimed).not.toContain(2);

      preparation.basePassing = true;
      preparation.work = Effect.void;
      expect(await runtime.runPromise(job.retry(command))).toMatchObject({ kind: 'job' });
      expect(launches).toHaveLength(1);
      expect((await runtime.runPromise(store.readControl())).restart).toEqual({ index: 2 });
    } finally {
      await runtime.dispose();
    }
  }
);

it.each(['In Progress', 'In Review', null])(
  'retries an admitted job fresh after its issue moved to project status %s',
  capabilityTests,
  async (projectStatus) => {
    const { runtime, store, intent, preparation, launches, inspections } =
      await freshRetryWithPreparedLaunch();
    preparation.projectStatus = projectStatus;
    try {
      const job = await runtime.runPromise(Job);
      const status = await runtime.runPromise(job.status());
      if (status.kind !== 'job' || !status.retry) throw new Error('Missing supported fresh retry');
      const command = { ...status.retry, jobId: intent.id };
      expect(await runtime.runPromise(job.retry(command))).toMatchObject({ kind: 'job' });
      expect(launches).toHaveLength(1);
      expect((await runtime.runPromise(store.readControl())).restart).toEqual({ index: 2 });
      expect(inspections.length).toBeGreaterThan(0);
      expect(inspections).toEqual(
        inspections.map(() => expect.objectContaining({ continuation: true }))
      );
    } finally {
      await runtime.dispose();
    }
  }
);

it(
  'rejects a fresh retry when the job is cancelled during launch preparation',
  capabilityTests,
  async () => {
    const { Deferred, Fiber } = await import('effect');
    const { runtime, store, intent, preparation, launches } = await freshRetryWithPreparedLaunch();
    try {
      const job = await runtime.runPromise(Job);
      const status = await runtime.runPromise(job.status());
      if (status.kind !== 'job' || !status.retry) throw new Error('Missing supported fresh retry');

      const command = { ...status.retry, jobId: intent.id };
      const result = await runtime.runPromise(
        Effect.gen(function* () {
          const preparing = yield* Deferred.make<void>();
          const finishPreparation = yield* Deferred.make<void>();
          preparation.work = Deferred.succeed(preparing, undefined).pipe(
            Effect.andThen(Deferred.await(finishPreparation))
          );

          const retry = yield* Effect.forkChild(job.retry(command));
          yield* Deferred.await(preparing);
          yield* job.cancel(intent.id);
          yield* Deferred.succeed(finishPreparation, undefined);
          return yield* Fiber.join(retry);
        }).pipe(Effect.timeout('5 seconds'))
      );
      expect(result).toEqual({ kind: 'rejected' });
      expect(await runtime.runPromise(job.status())).toMatchObject({
        kind: 'job',
        cancelled: true,
      });
      const control = await runtime.runPromise(store.readControl());
      expect(control.restart).toBeUndefined();
      expect(control.claimed).not.toContain(2);
      expect(launches).toHaveLength(0);
    } finally {
      await runtime.dispose();
    }
  }
);

it(
  'persists stage intent before launch, keeps uncertainty reserved, and reconciles without relaunch',
  capabilityTests,
  async () => {
    const store = controlledStore();
    let launches = 0;
    let found = false;
    let unavailable = false;
    let now = 1000;
    let sequence = 0;
    const investigations = new Map<string, { issue: number; startedAt: number }>();
    const dependencies = Layer.mergeAll(
      Layer.succeed(JobReporting, {
        begin: () => Effect.succeed(1),
        accepted: () => Effect.void,
        observed: () => Effect.void,
        failed: () => Effect.void,
        investigating: (intent) =>
          Effect.sync(() => {
            const id = String(++sequence);
            investigations.set(id, { issue: intent.issue, startedAt: now });
            return id;
          }),
        investigated: (id) =>
          Effect.sync(() => {
            investigations.delete(id);
          }),
      }),
      Layer.succeed(Time, { now: () => Clock.currentTimeMillis }),
      Layer.succeed(JobStore, store),
      Layer.succeed(Issues, {
        pullRequest: () => Effect.succeed({ kind: 'absent' as const }),
        inspect: () =>
          Effect.succeed({
            open: true,
            author: 'rafaeltab',
            labels: ['ready-for-agent'],
            projectStatus: 'Planned',
            blockers: [],
            blockersReady: true,
            url: 'https://github.com/rafaeltab/wallpaperdb/issues/576',
          }),
      }),
      Layer.succeed(Execution, {
        interrupt: () => Effect.void,
        inspectStage: () => Effect.succeed(null),
        sendStage: () => Effect.void,
        launch: () =>
          Effect.flatMap(store.read(), (intent) =>
            Effect.sync(() => {
              expect([...investigations.values()]).toEqual([{ issue: 576, startedAt: 1000 }]);
              expect(intent?.expectedStage).toBe('implementation');
              launches++;
              return { kind: 'uncertain' as const };
            })
          ),
        observe: () =>
          Effect.flatMap(
            Effect.sync(() => {
              expect([...investigations.values()]).toEqual([{ issue: 576, startedAt: now }]);
            }),
            () =>
              unavailable
                ? Effect.fail(new Unavailable({ operation: 'controlled-observation', cause: null }))
                : Effect.flatMap(store.read(), (intent) =>
                    Effect.succeed(
                      found
                        ? {
                            kind: 'found' as const,
                            threadId: 'thread-1',
                            status: 'running',
                            worktree: '/isolated',
                            branch: intent?.branch ?? '',
                            model: 'gpt-6.1-sol',
                          }
                        : { kind: 'absent' as const }
                    )
                  )
          ),
      })
    );
    const run = <A, E>(effect: Effect.Effect<A, E, Job>) =>
      Effect.runPromise(effect.pipe(Effect.provide(JobLive.pipe(Layer.provide(dependencies)))));
    expect(
      (
        await run(
          Effect.flatMap(Job, (job) => job.start({ issue: 576, base: 'a'.repeat(40), context: '' }))
        )
      ).kind
    ).toBe('job');
    expect(
      (
        await run(
          Effect.flatMap(Job, (job) => job.start({ issue: 577, base: 'a'.repeat(40), context: '' }))
        )
      ).kind
    ).toBe('occupied');
    await run(Effect.flatMap(Job, (job) => job.status()));
    expect(launches).toBe(1);
    expect(investigations.size).toBe(0);
    now = 2000;
    found = true;
    expect(await run(Effect.flatMap(Job, (job) => job.status()))).toMatchObject({
      kind: 'job',
      execution: { kind: 'found', threadId: 'thread-1' },
    });
    expect(launches).toBe(1);
    expect(investigations.size).toBe(0);
    const retained = await Effect.runPromise(store.read());
    unavailable = true;
    await expect(run(Effect.flatMap(Job, (job) => job.status()))).rejects.toMatchObject({
      operation: 'controlled-observation',
    });
    expect(investigations.size).toBe(0);
    expect(await Effect.runPromise(store.read())).toEqual(retained);
    expect(launches).toBe(1);
  }
);

it.each([
  { adoption: false, correction: undefined, scenario: 'unchanged ordinal' },
  { adoption: true, correction: undefined, scenario: 'adopted successor' },
  { adoption: false, correction: 'count', scenario: 'retained run count' },
  { adoption: false, correction: 'lower', scenario: 'retained count above the provider ordinal' },
  { adoption: false, correction: 'provider', scenario: 'rescheduled provider run' },
  { adoption: false, correction: 'race', scenario: 'a stale read after provider verification' },
  {
    adoption: false,
    correction: 'race',
    replacement: true,
    scenario: 'a stale read after a verified replacement question',
  },
])(
  'retains the parked question and its verified ordering after successive observations with $scenario',
  capabilityTests,
  async ({ adoption: adopted, correction, replacement }) => {
    const store = controlledStore();
    const [originalOrdinal, providerOrdinal] = correction === 'lower' ? [38, 1] : [1, 38];
    let corrected = false;
    let correctionReads = 0;
    let repeatQuestion = false;
    let closed = false;
    let unavailable = false;
    const dependencies = Layer.mergeAll(
      Layer.succeed(Time, { now: () => Effect.succeed(1000) }),
      Layer.succeed(JobStore, store),
      Layer.succeed(Issues, {
        inspect: () =>
          Effect.succeed({
            open: true,
            author: 'rafaeltab',
            labels: ['ready-for-agent'],
            projectStatus: 'Planned',
            blockers: [],
            blockersReady: true,
            url: 'https://github.com/rafaeltab/wallpaperdb/issues/729',
          }),
        pullRequest: () => Effect.succeed({ kind: 'absent' as const }),
      }),
      Layer.succeed(Execution, {
        launch: () => Effect.succeed({ kind: 'submitted' as const }),
        interrupt: () => Effect.void,
        sendStage: () => Effect.die('Closing a request must not send a continuation'),
        inspectStage: () => Effect.succeed(null),
        observe: (intent) => {
          const stale = correction === 'race' && corrected && correctionReads++ > 0;
          const question =
            corrected && !repeatQuestion
              ? replacement
                ? { id: 'q2', text: 'Replacement?' }
                : undefined
              : { id: 'q1', text: 'Choose?', startedAt: 500 };
          return Effect.succeed(
            unavailable
              ? { kind: 'unverified' as const, threadId: 'thread-729', status: 'unknown' }
              : {
                  kind: 'found' as const,
                  threadId: 'thread-729',
                  status: stale ? 'running' : 'waiting',
                  worktree: '/worker',
                  branch: intent.branch,
                  model: 'gpt-6.1-sol',
                  run: {
                    id: stale ? 'stale-run' : adopted && closed ? 'run-2' : 'run-1',
                    ordinal: stale
                      ? providerOrdinal - 1
                      : corrected
                        ? providerOrdinal
                        : adopted && closed
                          ? 2
                          : originalOrdinal,
                    ...(corrected || correction === 'provider'
                      ? { ordinalSource: 'provider' as const }
                      : {}),
                  },
                  ...(stale
                    ? { answeredQuestions: ['q1'] }
                    : closed
                      ? { closedQuestions: [adopted ? 'q2' : 'q1'] }
                      : { question }),
                }
          );
        },
      })
    );
    const run = <A, E>(effect: Effect.Effect<A, E, Job>) =>
      Effect.runPromise(effect.pipe(Effect.provide(JobLive.pipe(Layer.provide(dependencies)))));
    await run(
      Effect.flatMap(Job, (job) => job.start({ issue: 729, base: 'a'.repeat(40), context: '' }))
    );
    await run(Effect.flatMap(Job, (job) => job.status()));
    expect((await Effect.runPromise(store.readControl())).parked).toMatchObject({
      question: { id: 'q1' },
    });
    if (correction) {
      expect((await Effect.runPromise(store.readControl())).answerWait).toMatchObject({
        run: { id: 'run-1', ordinal: originalOrdinal },
        question: { id: 'q1' },
      });
      corrected = true;
      await run(Effect.flatMap(Job, (job) => job.status()));
      expect((await Effect.runPromise(store.readControl())).answerWait).toMatchObject({
        run: { id: 'run-1', ordinal: providerOrdinal },
        question: { id: replacement ? 'q2' : 'q1' },
        closed: undefined,
      });
      expect((await Effect.runPromise(store.readControl())).parked).toMatchObject({
        run: { id: 'run-1', ordinal: providerOrdinal },
        question: { id: 'q1' },
      });
      if (correction === 'race') {
        expect(correctionReads).toBeGreaterThan(1);
        expect(await Effect.runPromise(store.readStage(1))).toBeNull();
        return;
      }
      repeatQuestion = true;
      await run(Effect.flatMap(Job, (job) => job.status()));
      expect((await Effect.runPromise(store.readControl())).parked).toMatchObject({
        run: { id: 'run-1', ordinal: providerOrdinal },
        question: { id: 'q1' },
      });
    }
    if (adopted)
      await Effect.runPromise(
        store.saveStage({
          index: 1,
          stage: 'implementation',
          threadId: 'thread-729',
          commit: 'a'.repeat(40),
          previousRunId: 'run-1',
          observedRunId: 'run-2',
          ordinal: 2,
          question: { id: 'q2', text: 'Next decision?', startedAt: 700 },
        })
      );
    closed = true;
    await run(Effect.flatMap(Job, (job) => job.status()));
    expect((await Effect.runPromise(store.readControl())).parked).toMatchObject({
      closed: true,
      question: { id: adopted ? 'q2' : 'q1' },
    });
    if (correction)
      expect((await Effect.runPromise(store.readControl())).answerWait).toMatchObject({
        run: { id: 'run-1', ordinal: providerOrdinal },
        question: { id: 'q1' },
        closed: true,
      });
    unavailable = true;
    await run(Effect.flatMap(Job, (job) => job.status()));
    expect((await Effect.runPromise(store.readControl())).parked).toMatchObject({ closed: true });
  }
);

it.each([
  { newRun: false, concurrentTiming: false },
  { newRun: true, concurrentTiming: false },
  { newRun: false, concurrentTiming: true },
])(
  'retains a provisional question through unavailable observations (new run=$newRun, concurrent timing=$concurrentTiming)',
  capabilityTests,
  async ({ newRun, concurrentTiming }) => {
    const store = controlledStore();
    const intent = {
      id: 'provisional-729',
      issue: 729,
      issueUrl: 'https://github.com/rafaeltab/wallpaperdb/issues/729',
      branch: 'worker',
      base: 'a'.repeat(40),
      context: '',
      createdAt: 0,
      expectedStage: 'implementation' as const,
    };
    await Effect.runPromise(store.reserve(intent));
    await Effect.runPromise(
      store.saveStage({
        index: 0,
        stage: 'publication',
        threadId: 'thread-729',
        commit: intent.base,
        previousRunId: null,
      })
    );
    let replacement = false;
    let unavailable = false;
    let closed = false;
    let stale = false;
    let noQuestionOrdinal: number | undefined;
    let staleOrdinal = 1;
    const baseOrdinal = newRun ? 10 : 1;
    const reports: import('../src/capabilities/job/index.js').Status[] = [];
    let timingRecorded = false;
    const saveControl: JobStore['saveControl'] = (next, stage) =>
      Effect.gen(function* () {
        const answerWait = next.answerWait;
        if (stage || !concurrentTiming || timingRecorded || answerWait?.question?.id !== 'q2')
          return yield* store.saveControl(next, stage);
        const current = yield* store.readControl();
        timingRecorded = yield* store.saveControl({
          ...current,
          revision: current.revision + 1,
          answerWait: {
            ...answerWait,
            question: { id: 'q2', text: 'Previous replacement text', startedAt: 2000 },
          },
        });
        return yield* store.saveControl(next);
      });
    const deps = Layer.mergeAll(
      Layer.succeed(JobStore, { ...store, saveControl }),
      Layer.succeed(JobReporting, {
        begin: () => Effect.succeed(1),
        accepted: () => Effect.void,
        failed: () => Effect.void,
        observed: (_generation, value) =>
          Effect.sync(() => {
            reports.push(value);
          }),
      }),
      Layer.succeed(Time, { now: () => Effect.succeed(3000) }),
      Layer.succeed(Issues, {
        inspect: () => Effect.die('No new admission'),
        pullRequest: () =>
          replacement && !unavailable && !closed
            ? Effect.fail(
                new Unavailable({ operation: 'controlled-metadata', cause: 'injected failure' })
              )
            : Effect.succeed({ kind: 'absent' as const }),
      }),
      Layer.succeed(Execution, {
        launch: () => Effect.die('No new launch'),
        interrupt: () => Effect.void,
        sendStage: () => Effect.die('No continuation authority from reporting'),
        inspectStage: () => Effect.succeed(null),
        observe: () =>
          Effect.succeed(
            unavailable
              ? { kind: 'unverified' as const, threadId: 'thread-729', status: 'unknown' }
              : {
                  kind: 'found' as const,
                  threadId: 'thread-729',
                  status: 'waiting-for-input',
                  branch: intent.branch,
                  worktree: '/worker',
                  model: 'gpt-6.1-sol',
                  run: {
                    id: noQuestionOrdinal
                      ? `run-${noQuestionOrdinal}`
                      : stale
                        ? `run-${staleOrdinal}`
                        : `run-${baseOrdinal + (replacement && newRun ? 1 : 0)}`,
                    ordinal:
                      noQuestionOrdinal ??
                      (stale ? staleOrdinal : baseOrdinal + (replacement && newRun ? 1 : 0)),
                  },
                  question: noQuestionOrdinal
                    ? undefined
                    : stale
                      ? { id: 'old-unrelated', text: 'Stale question', startedAt: 500 }
                      : closed
                        ? undefined
                        : replacement
                          ? {
                              id: 'q2',
                              text: 'Replacement decision',
                              startedAt: concurrentTiming ? undefined : 2000,
                            }
                          : { id: 'q1', text: 'First decision', startedAt: 1000 },
                  closedQuestions: noQuestionOrdinal
                    ? []
                    : replacement
                      ? closed
                        ? ['q1', 'q2']
                        : ['q1']
                      : [],
                }
          ),
      })
    );
    const run = <A, E>(effect: Effect.Effect<A, E, Job>) =>
      Effect.runPromise(effect.pipe(Effect.provide(JobLive.pipe(Layer.provide(deps)))));
    if (newRun) {
      replacement = true;
      noQuestionOrdinal = 9;
      await run(Effect.exit(Effect.flatMap(Job, (job) => job.status())));
      expect(await Effect.runPromise(store.readControl())).toMatchObject({
        answerWait: { closed: true, run: { id: 'run-9', ordinal: 9 } },
      });
      noQuestionOrdinal = undefined;
      stale = true;
      staleOrdinal = 8;
      const count = reports.length;
      await run(Effect.exit(Effect.flatMap(Job, (job) => job.status())));
      expect(reports[count]).toMatchObject({ execution: { question: undefined } });
      expect(await Effect.runPromise(store.readControl())).toMatchObject({
        answerWait: { closed: true, run: { id: 'run-9', ordinal: 9 } },
      });
      stale = false;
      replacement = false;
    }
    await run(Effect.flatMap(Job, (job) => job.status()));
    replacement = true;
    expect(await run(Effect.exit(Effect.flatMap(Job, (job) => job.status())))).toMatchObject({
      _tag: 'Failure',
    });
    expect(timingRecorded).toBe(concurrentTiming);
    expect(await Effect.runPromise(store.readControl())).toMatchObject({
      answerWait: { question: { id: 'q2', text: 'Replacement decision', startedAt: 2000 } },
    });
    unavailable = true;
    await run(Effect.flatMap(Job, (job) => job.status()));
    expect(await Effect.runPromise(store.readControl())).toMatchObject({
      answerWait: { question: { id: 'q2', startedAt: 2000 } },
    });
    unavailable = false;
    closed = true;
    await run(Effect.flatMap(Job, (job) => job.status()));
    expect(await Effect.runPromise(store.readControl())).toMatchObject({
      answerWait: { closed: true, question: { id: 'q2' } },
    });
    if (newRun) {
      for (const ordinal of [14, 16]) {
        noQuestionOrdinal = ordinal;
        await run(Effect.flatMap(Job, (job) => job.status()));
        expect(await Effect.runPromise(store.readControl())).toMatchObject({
          answerWait: { closed: true, run: { id: `run-${ordinal}`, ordinal } },
        });
      }
      noQuestionOrdinal = undefined;
      staleOrdinal = 15;
      stale = true;
      const count = reports.length;
      await run(Effect.flatMap(Job, (job) => job.status()));
      expect(reports[count]).toMatchObject({ execution: { kind: 'found', question: undefined } });
      expect(await Effect.runPromise(store.readControl())).toMatchObject({
        answerWait: { closed: true, question: { id: 'q2' } },
      });
    }
  }
);

async function investigationFixture(
  stage: 'implementation' | 'review' | 'publication',
  resume = false
) {
  const { Deferred, ManagedRuntime } = await import('effect');
  const store = controlledStore();
  const intent = {
    id: 'reconciliation-owner',
    issue: 723,
    issueUrl: 'https://github.com/rafaeltab/wallpaperdb/issues/723',
    branch: 'issue-723',
    base: 'a'.repeat(40),
    context: '',
    createdAt: 0,
    expectedStage: 'implementation' as const,
  };
  await Effect.runPromise(store.reserve(intent));
  await Effect.runPromise(
    store.saveStage({
      index: 0,
      stage: 'implementation',
      threadId: 'thread-723',
      commit: intent.base,
      previousRunId: null,
    })
  );
  await Effect.runPromise(
    store.saveStage({
      index: 1,
      stage,
      threadId: 'thread-723',
      commit: intent.base,
      previousRunId: resume ? 'run-0' : 'run-1',
      ordinal: resume ? 1 : 2,
      resume: true,
      receiptProtocol: 'delivery-v1',
    })
  );
  if (resume)
    await Effect.runPromise(
      store.saveControl({
        revision: 0,
        cancelled: false,
        claimed: [],
        parked: {
          index: 1,
          run: { id: 'run-1', ordinal: 1 },
          question: { id: 'question-1', text: 'Continue?' },
          closed: true,
        },
      })
    );
  const observed = await Effect.runPromise(Deferred.make<void>());
  const observeRelease = await Effect.runPromise(Deferred.make<void>());
  const inspected = await Effect.runPromise(Deferred.make<void>());
  const inspectRelease = await Effect.runPromise(Deferred.make<void>());
  const investigations = new Map<
    string,
    import('../src/capabilities/job/index.js').ExecutionInvestigation
  >();
  let sequence = 0;
  let now = 1000;
  let fail = false;
  let sends = 0;
  const runtime = ManagedRuntime.make(
    JobLive.pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.succeed(JobStore, store),
          Layer.succeed(Time, { now: () => Effect.sync(() => now) }),
          Layer.succeed(JobReporting, {
            begin: () => Effect.succeed(1),
            accepted: () => Effect.void,
            observed: () => Effect.void,
            failed: () => Effect.void,
            investigating: (value, responsibility) =>
              Effect.sync(() => {
                const id = `investigation-${++sequence}`;
                investigations.set(id, {
                  id,
                  issue: value.issue,
                  stage: responsibility,
                  startedAt: now,
                });
                return id;
              }),
            investigated: (id) =>
              Effect.sync(() => {
                investigations.delete(id);
              }),
          }),
          Layer.succeed(Issues, {
            inspect: () => Effect.die('No new admission during reconciliation'),
            pullRequest: () => Effect.succeed({ kind: 'absent' }),
          }),
          Layer.succeed(Execution, {
            launch: () => Effect.die('Uncertain effects must not be repeated'),
            interrupt: () => Effect.void,
            sendStage: () =>
              Effect.sync(() => {
                sends++;
              }),
            observe: (_intent, request) =>
              Effect.gen(function* () {
                if (resume && request?.index === 1)
                  return {
                    kind: 'found' as const,
                    threadId: 'thread-723',
                    status: 'completed',
                    branch: intent.branch,
                    worktree: '/worker',
                    model: 'gpt-6.1-sol',
                    run: { id: 'run-1', ordinal: 1 },
                  };
                yield* Deferred.succeed(observed, undefined);
                yield* Deferred.await(observeRelease);
                return {
                  kind: 'found' as const,
                  threadId: 'thread-723',
                  status: 'running',
                  branch: intent.branch,
                  worktree: '/worker',
                  model: 'gpt-6.1-sol',
                  run: { id: 'run-2', ordinal: 2 },
                };
              }),
            inspectStage: () =>
              Effect.gen(function* () {
                yield* Deferred.succeed(inspected, undefined);
                yield* Deferred.await(inspectRelease);
                if (fail)
                  return yield* Effect.fail(
                    new Unavailable({ operation: 'controlled-inspection', cause: null })
                  );
                return null;
              }),
          })
        )
      )
    )
  );
  return {
    intent,
    store,
    runtime,
    facts: () => [...investigations.values()],
    clock: (value: number) => {
      now = value;
    },
    fail: () => {
      fail = true;
    },
    sends: () => sends,
    observed: () => Effect.runPromise(Deferred.await(observed)),
    inspected: () => Effect.runPromise(Deferred.await(inspected)),
    releaseObservation: () => Effect.runPromise(Deferred.succeed(observeRelease, undefined)),
    releaseInspection: () => Effect.runPromise(Deferred.succeed(inspectRelease, undefined)),
    close: async () => {
      await Effect.runPromise(Deferred.succeed(observeRelease, undefined));
      await Effect.runPromise(Deferred.succeed(inspectRelease, undefined));
      await runtime.dispose();
    },
  };
}

it.each(['implementation', 'review', 'publication'] as const)(
  'keeps restored %s reconciliation in its retained responsibility throughout investigation',
  capabilityTests,
  async (stage) => {
    const f = await investigationFixture(stage);
    try {
      const operation = f.runtime.runPromise(Effect.flatMap(Job, (job) => job.status()));
      await f.observed();
      expect(f.facts()).toEqual([{ id: expect.any(String), issue: 723, stage, startedAt: 1000 }]);
      const current = f.facts();
      f.clock(2000);
      await f.releaseObservation();
      await f.inspected();
      expect(f.facts()).toEqual(current);
      await f.releaseInspection();
      expect(await operation).toMatchObject({ kind: 'job', delivery: { stage } });
      expect(f.facts()).toEqual([]);
    } finally {
      await f.close();
    }
  }
);

it.each([false, true])(
  'owns resumed review investigation until settlement, failure=%s',
  capabilityTests,
  async (failure) => {
    const f = await investigationFixture('review', true);
    try {
      if (failure) f.fail();
      const operation = f.runtime
        .runPromise(
          Effect.flatMap(Job, (job) =>
            job.resume({
              jobId: f.intent.id,
              index: 1,
              questionId: 'question-1',
            })
          )
        )
        .then(
          (value) => ({ kind: 'success' as const, value }),
          (error) => ({ kind: 'failure' as const, error })
        );
      await f.observed();
      expect(f.facts()).toEqual([
        { id: expect.any(String), issue: 723, stage: 'review', startedAt: 1000 },
      ]);
      const current = f.facts();
      f.clock(2000);
      await f.releaseObservation();
      await f.inspected();
      expect(f.facts()).toEqual(current);
      await f.releaseInspection();
      const result = await operation;
      if (failure)
        expect(result).toMatchObject({
          kind: 'failure',
          error: { operation: 'controlled-inspection' },
        });
      else
        expect(result).toMatchObject({
          kind: 'success',
          value: { kind: 'job', delivery: { stage: 'review' } },
        });
      expect(f.facts()).toEqual([]);
      expect(f.sends()).toBe(1);
      expect(await Effect.runPromise(f.store.read())).toEqual(f.intent);
      expect((await Effect.runPromise(f.store.readControl())).claimed).toContain(2);
    } finally {
      await f.close();
    }
  }
);

it.each([
  { firstObservation: false, explicit: false },
  { firstObservation: true, explicit: false },
  { firstObservation: false, explicit: true },
])(
  'keeps a fresh retry bound to its retained comparison, first observation=$firstObservation explicit=$explicit',
  capabilityTests,
  async ({ firstObservation, explicit }) => {
    const { Deferred, ManagedRuntime } = await import('effect');
    const { AgentReconciliationPolicy } = await import('../src/capabilities/job/index.js');
    const store = controlledStore();
    const intent = {
      id: 'fresh-retry-owner',
      issue: 723,
      issueUrl: 'https://github.com/rafaeltab/wallpaperdb/issues/723',
      branch: 'issue-723',
      base: 'a'.repeat(40),
      context: '',
      createdAt: 0,
      expectedStage: 'implementation' as const,
      ...(explicit
        ? { actionId: 'original-implementation', basePullRequest: 42, prBase: 'factory/parent' }
        : {}),
    };
    await Effect.runPromise(store.reserve(intent));
    await Effect.runPromise(
      store.saveStage({
        index: 0,
        stage: 'implementation',
        threadId: 'old-thread',
        commit: intent.base,
        previousRunId: null,
      })
    );
    await Effect.runPromise(
      store.saveStage({
        index: 1,
        stage: 'implementation',
        threadId: 'old-thread',
        commit: intent.base,
        previousRunId: 'run-1',
        ordinal: 2,
        resume: true,
        receiptProtocol: 'delivery-v1',
      })
    );
    const entered = await Effect.runPromise(Deferred.make<void>());
    const release = await Effect.runPromise(Deferred.make<void>());
    const live = new Map<
      string,
      import('../src/capabilities/job/index.js').ExecutionInvestigation
    >();
    let sequence = 0;
    let launches = 0;
    let observedPr = 43;
    let hold = false;
    const runtime = ManagedRuntime.make(
      JobLive.pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.succeed(JobStore, store),
            Layer.succeed(AgentReconciliationPolicy, { limit: 0 }),
            Layer.succeed(Time, { now: () => Effect.succeed(1000) }),
            Layer.succeed(JobReporting, {
              begin: () => Effect.succeed(1),
              accepted: () => Effect.void,
              observed: () => Effect.void,
              failed: () => Effect.void,
              investigating: (value, stage) =>
                Effect.sync(() => {
                  const id = `retry-investigation-${++sequence}`;
                  live.set(id, { id, issue: value.issue, stage, startedAt: 1000 });
                  return id;
                }),
              investigated: (id) =>
                Effect.sync(() => {
                  live.delete(id);
                }),
            }),
            Layer.succeed(Issues, {
              pullRequest: () => Effect.succeed({ kind: 'absent' }),
              inspect: () =>
                Effect.succeed({
                  open: true,
                  author: 'rafaeltab',
                  labels: ['ready-for-agent'],
                  projectStatus: 'Planned',
                  blockers: [],
                  blockersReady: true,
                  url: intent.issueUrl,
                  prerequisite: explicit
                    ? {
                        base: intent.base,
                        prBase: 'factory/parent',
                        evidence: 'Verified passing checks',
                        pullRequest: observedPr,
                      }
                    : undefined,
                }),
            }),
            Layer.succeed(Execution, {
              launch: () =>
                Effect.sync(() => {
                  launches++;
                  return { kind: 'uncertain' as const };
                }),
              sendStage: () => Effect.void,
              interrupt: () => Effect.void,
              observe: (active) =>
                Effect.gen(function* () {
                  if (hold || (firstObservation && launches > 0)) {
                    yield* Deferred.succeed(entered, undefined);
                    yield* Deferred.await(release);
                  }
                  return launches
                    ? { kind: 'absent' as const }
                    : {
                        kind: 'found' as const,
                        threadId: 'old-thread',
                        status: 'failed',
                        branch: active.branch,
                        worktree: '/worker',
                        model: 'gpt-6.1-sol',
                        run: { id: 'run-2', ordinal: 2 },
                      };
                }),
              inspectStage: (_active, request) =>
                Effect.succeed({
                  stageIndex: request.index,
                  runId: 'run-2',
                  ordinal: 2,
                  commit: intent.base,
                  accepted: false,
                  idle: true,
                  worktreeClean: true,
                }),
            })
          )
        )
      )
    );
    try {
      const job = await runtime.runPromise(Job);
      const stopped = await runtime.runPromise(job.status());
      if (stopped.kind !== 'job' || !stopped.retry)
        throw new Error('Missing supported fresh retry');
      const command = { ...stopped.retry, jobId: intent.id };
      if (explicit) {
        expect(await runtime.runPromise(job.retry(command))).toEqual({ kind: 'rejected' });
        expect(launches).toBe(0);
        observedPr = 42;
      }
      const retry = runtime.runPromise(job.retry(command));
      if (!firstObservation) {
        expect(await retry).toMatchObject({ kind: 'job', execution: { kind: 'absent' } });
        hold = true;
      }
      const observation = firstObservation ? retry : runtime.runPromise(job.status());
      await Effect.runPromise(Deferred.await(entered));
      expect([...live.values()]).toEqual([
        { id: expect.any(String), issue: 723, stage: undefined, startedAt: 1000 },
      ]);
      await Effect.runPromise(Deferred.succeed(release, undefined));
      expect(await observation).toMatchObject({ kind: 'job', execution: { kind: 'absent' } });
      expect((await Effect.runPromise(store.readControl())).restart).toEqual({ index: 2 });
      expect([...live.values()]).toEqual([]);
      expect(launches).toBe(1);
      expect((await Effect.runPromise(store.readControl())).claimed).toEqual([1, 2]);
      expect(await Effect.runPromise(store.readStage(2))).toBeNull();
    } finally {
      await Effect.runPromise(Deferred.succeed(release, undefined));
      await runtime.dispose();
    }
  }
);

it.each(['eligible', 'unauthorized', 'superseded', 'claimed', 'unplanned'] as const)(
  'reconciles an unclaimed launch after restart, state=%s',
  capabilityTests,
  async (state) => {
    const store = controlledStore();
    const base = 'a'.repeat(40);
    const prBase = 'factory/published';
    const command = {
      actionId: 'first',
      issue: 577,
      base,
      prBase,
      basePullRequest: 42,
      context: '',
    };
    let loseClaim = true;
    let eligibility: typeof state | 'ci-pending' = 'eligible';
    let projectStatus = 'Planned';
    let inspections = 0;
    const launches: Intent[] = [];
    const interrupts: Intent[] = [];
    const dependencies = Layer.mergeAll(
      Layer.succeed(Time, { now: () => Effect.succeed(1000) }),
      Layer.succeed(JobStore, {
        ...store,
        claimLaunch: (disposition) =>
          loseClaim
            ? Effect.fail(new Unavailable({ operation: 'injected-claim-failure', cause: null }))
            : store.claimLaunch(disposition),
      }),
      Layer.succeed(Issues, {
        pullRequest: () => Effect.succeed({ kind: 'absent' }),
        observeImplementationBase: (pr) =>
          Effect.sync(() => {
            expect(pr).toBe(command.basePullRequest);
            return {
              open: true,
              head: eligibility === 'superseded' ? 'b'.repeat(40) : base,
              branch: prBase,
            };
          }),
        inspect: (number, comparison) =>
          Effect.gen(function* () {
            expect(number).toBe(command.issue);
            expect(comparison).toMatchObject({ explicit: true, base, prBase });
            inspections++;
            if (eligibility === 'claimed') yield* store.claimLaunch();
            const qualifying = eligibility === 'eligible' || eligibility === 'unplanned';
            return {
              open: eligibility !== 'unauthorized',
              author: 'rafaeltab',
              labels: ['ready-for-agent'],
              projectStatus,
              blockers: [],
              blockersReady: qualifying,
              url: 'https://github.com/rafaeltab/wallpaperdb/issues/577',
              prerequisite: qualifying
                ? { base, prBase, pullRequest: 42, evidence: '[]' }
                : undefined,
            };
          }),
      }),
      Layer.succeed(Execution, {
        interrupt: (intent) =>
          Effect.sync(() => {
            interrupts.push(intent);
          }),
        inspectStage: () => Effect.succeed(null),
        sendStage: () => Effect.void,
        observe: () => Effect.succeed({ kind: 'absent' }),
        launch: (intent) =>
          Effect.sync(() => {
            launches.push(intent);
            return { kind: 'uncertain' as const };
          }),
      })
    );
    const start = (requested = command) =>
      Effect.runPromise(
        Effect.flatMap(Job, (job) => job.start(requested)).pipe(
          Effect.provide(JobLive.pipe(Layer.provide(dependencies)))
        )
      );
    if (state === 'eligible') {
      eligibility = 'ci-pending';
      await expect(start()).resolves.toEqual({ kind: 'occupied', launchDeferred: true });
      expect(await Effect.runPromise(store.read())).toBeNull();
      expect(launches).toHaveLength(0);
      eligibility = 'eligible';
    }
    await expect(start()).rejects.toMatchObject({ operation: 'injected-claim-failure' });
    expect(launches).toHaveLength(0);
    const retained = await Effect.runPromise(store.read());
    expect(retained).toMatchObject({ actionId: 'first' });
    loseClaim = false;
    eligibility = state;
    if (state === 'unplanned') projectStatus = 'In Progress';
    if (state === 'claimed') {
      await expect(start()).resolves.toEqual({ kind: 'occupied' });
      expect(await Effect.runPromise(store.launchClaim())).toBe('claimed');
      expect(launches).toHaveLength(0);
      return;
    }
    if (state !== 'eligible') {
      const rejected = await start();
      expect(rejected).toMatchObject({
        kind: 'job',
        launchRejected: true,
        intent: { actionId: 'first' },
      });
      expect(await Effect.runPromise(store.launchClaim())).toBe('rejected');
      eligibility = 'eligible';
      projectStatus = 'Planned';
      expect(await start()).toEqual(rejected);
      expect(launches).toHaveLength(0);
      return;
    }
    const replay = {
      ...command,
      base: 'c'.repeat(40),
      prBase: 'another-base',
      basePullRequest: 43,
      context: 'new scope',
    };
    eligibility = 'ci-pending';
    await expect(start(replay)).resolves.toEqual({ kind: 'occupied', launchDeferred: true });
    expect(await Effect.runPromise(store.launchClaim())).toBe('unclaimed');
    expect(await Effect.runPromise(store.read())).toEqual(retained);
    eligibility = 'eligible';
    await expect(start(replay)).resolves.toMatchObject({
      kind: 'job',
      intent: { id: retained?.id, ...command },
    });
    await expect(start()).resolves.toEqual({ kind: 'occupied' });
    expect(launches).toEqual([retained]);
    projectStatus = 'In Progress';
    const inspectedBeforeStatusChange = inspections;
    await expect(start()).resolves.toEqual({ kind: 'occupied' });
    expect(inspections).toBe(inspectedBeforeStatusChange);
    expect(await Effect.runPromise(store.launchClaim())).toBe('claimed');
    expect(await Effect.runPromise(store.readControl())).toMatchObject({ cancelled: false });
    expect(launches).toEqual([retained]);
    expect(interrupts).toHaveLength(0);
  }
);
