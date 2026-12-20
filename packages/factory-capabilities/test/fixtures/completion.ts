import { Effect, Layer, ManagedRuntime } from 'effect';
import {
  AgentReconciliationPolicy,
  Execution,
  Issues,
  Job,
  JobLive,
  JobStore,
  Time,
  Unavailable,
  JobReporting,
  type StageRequest,
  type StageEvidence,
} from '../../src/capabilities/job/index.js';
import { controlledStore } from './store.js';
import { admitted } from './issues.js';

export async function completionFixture(
  limit = 3,
  store: JobStore = controlledStore(),
  verified?: () => Effect.Effect<void>,
  reporting?: JobReporting,
  launch?: { threadId: string; discoveryAvailable: boolean }
) {
  let base: string | undefined;
  let unexpectedBase = false;
  let accepted = false;
  let idle = false;
  let providerLimited: StageEvidence['providerLimited'];
  let observationStatus: string | undefined;
  let observationAfterInspection: string | undefined;
  let migrationRequired: boolean | undefined = false;
  let rejection: StageEvidence['rejection'];
  let dependencies: readonly string[] | undefined;
  let clean = true;
  let run = 1;
  let runAfterInspection: number | undefined;
  let afterInspection: Effect.Effect<unknown, Unavailable> | undefined;
  let runStartedAt: number | undefined;
  let commit = 'b'.repeat(40);
  let prCommit = commit;
  let ready = false;
  let landed = false;
  let lifecycle: string | undefined;
  let manual = false;
  let managedIdle: boolean | 'unavailable' = true;
  let failed = false;
  let dependencyResult: 'valid' | 'invalid' | 'cycle' = 'valid';
  let handbackVerified = false;
  let lost = false;
  let inspectFailed = false;
  let checkoutUnverified = false;
  let publicationUnavailable = false;
  let publicationAbsent = false;
  let comparisonAbsent = false;
  let comparisonTargetMatched = true;
  const sends: StageRequest[] = [];
  const interrupts: string[] = [];
  const releases: number[] = [];
  const runtime = ManagedRuntime.make(
    JobLive.pipe(
      Layer.provide(
        Layer.mergeAll(
          reporting ? Layer.succeed(JobReporting, reporting) : Layer.empty,
          Layer.succeed(JobStore, store),
          Layer.succeed(Time, { now: () => Effect.succeed(100) }),
          Layer.succeed(AgentReconciliationPolicy, { limit }),
          Layer.succeed(Issues, {
            ...admitted,
            validateDependencies: () => Effect.succeed(dependencyResult),
            verifyHandback: () =>
              Effect.gen(function* () {
                const result = handbackVerified;
                if (result && verified) yield* verified();
                return result;
              }),
            inspect: () =>
              Effect.succeed({
                open: true,
                author: 'rafaeltab',
                labels: ['ready-for-agent'],
                projectStatus: 'Planned',
                blockers: [],
                blockersReady: true,
                url: 'https://github.com/rafaeltab/wallpaperdb/issues/757',
              }),
            pullRequest: (_intent, purpose) =>
              publicationAbsent || (purpose === 'comparison' && comparisonAbsent)
                ? Effect.succeed({ kind: 'absent' as const })
                : publicationUnavailable && purpose === undefined
                  ? Effect.fail(
                      new Unavailable({ operation: 'observe-publication', cause: 'outage' })
                    )
                  : Effect.succeed({
                      kind: 'found' as const,
                      ...(purpose ? { number: 999 } : {}),
                      ...(purpose === 'landing' ? { comparisonTargetMatched } : {}),
                      url: 'https://github.com/rafaeltab/wallpaperdb/pull/999',
                      commit: prCommit,
                      ready,
                      landed,
                      lifecycle,
                      ...(failed ? { ci: { failed: true, progress: 'Completed failed CI' } } : {}),
                    }),
          }),
          Layer.succeed(Execution, {
            isIdle: () =>
              managedIdle === 'unavailable'
                ? Effect.fail(new Unavailable({ operation: 'is-idle', cause: 'controlled outage' }))
                : Effect.succeed(managedIdle),
            release: (intent) =>
              Effect.sync(() => {
                releases.push(intent.issue);
              }),
            launch: () =>
              Effect.succeed({ kind: 'submitted' as const, threadId: launch?.threadId }),
            interrupt: (_intent, threadId) =>
              Effect.sync(() => {
                interrupts.push(threadId);
              }),
            observe: (intent, stage) => {
              if (checkoutUnverified)
                return Effect.succeed({
                  kind: 'unverified' as const,
                  threadId: 'owner',
                  status: observationStatus ?? (idle ? 'completed' : 'running'),
                  run: { id: `run-${run}`, ordinal: run },
                });
              return launch && !launch.discoveryAvailable && !stage
                ? Effect.succeed({ kind: 'ambiguous' as const })
                : Effect.succeed({
                    kind: 'found' as const,
                    threadId: 'owner',
                    manual: manual ? { runId: `run-${run}` } : undefined,
                    status: observationStatus ?? (idle ? 'completed' : 'running'),
                    run: {
                      id: `run-${run}`,
                      ordinal: run,
                      ...(runStartedAt === undefined ? {} : { startedAt: runStartedAt }),
                    },
                    worktree: '/owner',
                    branch: intent.branch,
                    model: 'gpt-6.1-sol',
                  });
            },
            inspectStage: (_intent, stage) =>
              Effect.suspend(() => {
                observationStatus = observationAfterInspection ?? observationStatus;
                const inspectedRun = run;
                run = runAfterInspection ?? run;
                runAfterInspection = undefined;
                const update = afterInspection;
                afterInspection = undefined;
                const evidence: Effect.Effect<StageEvidence, Unavailable> = inspectFailed
                  ? Effect.fail(
                      new Unavailable({ operation: 'inspect-stage', cause: 'controlled outage' })
                    )
                  : Effect.succeed({
                      base,
                      unexpectedBase,
                      runId: `run-${inspectedRun}`,
                      ordinal: inspectedRun,
                      stageIndex: stage.index,
                      commit,
                      accepted,
                      idle,
                      providerLimited,
                      migrationRequired,
                      rejection,
                      dependencies,
                      worktreeClean: clean,
                      linked: ['https://github.com/rafaeltab/wallpaperdb/pull/999'],
                    } satisfies StageEvidence);
                return update ? evidence.pipe(Effect.tap(() => update)) : evidence;
              }),
            sendStage: (_intent, stage) =>
              Effect.sync(() => {
                sends.push(stage);
                run++;
                accepted = false;
                idle = false;
              }).pipe(
                Effect.andThen(() =>
                  lost
                    ? Effect.fail(
                        new Unavailable({
                          operation: 'deliver-stage-uncertain',
                          cause: 'lost response',
                        })
                      )
                    : Effect.void
                )
              ),
          })
        )
      )
    )
  );
  const call = <A>(
    fn: (job: import('../../src/capabilities/job/index.js').Job) => Effect.Effect<A, unknown>
  ) => runtime.runPromise(Effect.flatMap(Job, fn));
  await call((job) => job.start({ issue: 757, base: 'a'.repeat(40), context: 'issue only' }));
  return {
    store,
    sends,
    interrupts,
    releases,
    status: () => call((job) => job.status()),
    close: () => runtime.dispose(),
    resume: (command: import('../../src/capabilities/job/index.js').Resume) =>
      call((job) => job.resume(command)),
    retry: (command: import('../../src/capabilities/job/index.js').Retry) =>
      call((job) => job.retry(command)),
    cancel: (id: string) => call((job) => job.cancel(id)),
    state: (change: {
      base?: string;
      unexpectedBase?: boolean;
      accepted?: boolean;
      idle?: boolean;
      providerLimited?: StageEvidence['providerLimited'];
      migrationRequired?: boolean;
      dependencies?: readonly string[];
      commit?: string;
      prCommit?: string;
      ready?: boolean;
      landed?: boolean;
      lifecycle?: string;
      manual?: boolean;
      managedIdle?: boolean | 'unavailable';
      failed?: boolean;
      clean?: boolean;
      rejection?: StageEvidence['rejection'];
      lost?: boolean;
      inspectFailed?: boolean;
      checkoutUnverified?: boolean;
      publicationUnavailable?: boolean;
      publicationAbsent?: boolean;
      comparisonAbsent?: boolean;
      comparisonTargetMatched?: boolean;
      run?: number;
      runAfterInspection?: number;
      afterInspection?: Effect.Effect<unknown, Unavailable>;
      runStartedAt?: number;
      observationStatus?: string;
      observationAfterInspection?: string;
      dependencyResult?: 'valid' | 'invalid' | 'cycle';
      handbackVerified?: boolean;
    }) => {
      base = change.base ?? base;
      runStartedAt = change.runStartedAt ?? runStartedAt;
      unexpectedBase = change.unexpectedBase ?? unexpectedBase;
      dependencyResult = change.dependencyResult ?? dependencyResult;
      handbackVerified = change.handbackVerified ?? handbackVerified;
      accepted = change.accepted ?? accepted;
      idle = change.idle ?? idle;
      if ('providerLimited' in change) providerLimited = change.providerLimited;
      if ('migrationRequired' in change) migrationRequired = change.migrationRequired;
      if ('rejection' in change) rejection = change.rejection;
      dependencies = change.dependencies ?? dependencies;
      commit = change.commit ?? commit;
      prCommit = change.prCommit ?? prCommit;
      ready = change.ready ?? ready;
      landed = change.landed ?? landed;
      lifecycle = change.lifecycle ?? lifecycle;
      manual = change.manual ?? manual;
      managedIdle = change.managedIdle ?? managedIdle;
      failed = change.failed ?? failed;
      clean = change.clean ?? clean;
      lost = change.lost ?? lost;
      inspectFailed = change.inspectFailed ?? inspectFailed;
      checkoutUnverified = change.checkoutUnverified ?? checkoutUnverified;
      publicationUnavailable = change.publicationUnavailable ?? publicationUnavailable;
      publicationAbsent = change.publicationAbsent ?? publicationAbsent;
      comparisonAbsent = change.comparisonAbsent ?? comparisonAbsent;
      comparisonTargetMatched = change.comparisonTargetMatched ?? comparisonTargetMatched;
      run = change.run ?? run;
      runAfterInspection = change.runAfterInspection ?? runAfterInspection;
      afterInspection = change.afterInspection ?? afterInspection;
      observationStatus = change.observationStatus ?? observationStatus;
      observationAfterInspection = change.observationAfterInspection ?? observationAfterInspection;
    },
  };
}
