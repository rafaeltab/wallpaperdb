import {
  ManagedRebaseLive,
  RebaseHosting,
  RebaseResolver,
  RebaseSource,
} from '@wallpaperdb/factory-capabilities/rebase';
import { gitRebaseSource } from '@wallpaperdb/factory-adapter-git';
import { ExecutionConfiguration } from '@wallpaperdb/factory-capabilities/job';
import {
  Reporting,
  ReportingStore,
  ReportingLive,
  JobReportingLive,
  Threads,
  ThreadsLive,
  ThreadSource,
  ThreadStore,
  Observations,
  ObservationsLive,
  ObservationStore,
  ObservationCheckpoints,
  ObservationSource,
  LocalSnapshot,
  type LocalWork,
} from '@wallpaperdb/factory-capabilities/observe';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { Cause, Effect, Exit, Layer, ManagedRuntime, Scope } from 'effect';
import { z } from 'zod';
import {
  AgentReconciliationPolicy,
  defaultAgentReconciliationLimit,
  JobReporting,
  Execution,
  Issues,
  Job,
  JobLive,
  JobStore,
  Time,
  Unavailable,
  type Status,
  type ObserveAdmission,
} from '@wallpaperdb/factory-capabilities/job';
import { systemTime } from '@wallpaperdb/factory-adapter-git';
import {
  fileStore,
  fileScheduleStore,
  jobStateDirectory,
  sqliteAttemptStore,
  sqliteThreads,
  sqliteObservations,
  sqliteLocalSnapshot,
  sqliteScheduleObservations,
  sqlitePlanningSafety,
  sqliteObservationCheckpoints,
} from '@wallpaperdb/factory-adapter-store';
import {
  Attempts,
  AttemptsLive,
  AttemptStore,
  PlanLive,
  Plan,
  type ScheduleState,
  PlanningDiscovery,
  PlanningDiscoveryLive,
  PlanningSource,
  IPlanner,
  Scheduler,
  SchedulerLive,
  CiRepairChecks,
  ciRepairChecks,
  CiRepairLive,
  CiRepairWorker,
  ciFailureEvidence,
  currentCiRepairComparisons,
  retainCiFailure,
  capacityOccupied,
  publishedRebases,
  JobPool,
  ScheduleStore,
  ScheduleObservations,
  PlanningSafety,
  PlanningSafetyLive,
  StartupPermissions,
  assessPermissions,
  PlanningSafetyStore,
} from '@wallpaperdb/factory-capabilities/plan';
import {
  githubIssues,
  syncedAdmission,
  githubPlanning,
  githubObservations,
  githubRequests,
  scheduledStackRegistrations,
  githubPermissionObservations,
  githubRebaseHosting,
  verifyCiRepairComparison,
  gitPermissionObservations,
  type VerifiedPrerequisite,
} from '@wallpaperdb/factory-adapter-github';
import {
  t3Metadata,
  t3Execution,
  t3Planner,
  t3ExecutionConfiguration,
  t3PermissionObservations,
  t3Observations,
  t3ObserverCredential,
  fileMcpAuthorization,
  managedMcpAuthorization,
  t3McpSessionIssuer,
  type McpSessionIssuer,
  t3RebaseResolver,
  t3CiRepair,
  t3Runtime,
  T3RuntimeUnavailable,
  type T3Observations,
} from '@wallpaperdb/factory-adapter-t3';
import {
  ReconciliationReset,
  ReconciliationResetLive,
} from '@wallpaperdb/factory-capabilities/board';
import { factoryServer } from '../http/index.js';
import { command, stateDirectory } from '@wallpaperdb/factory-platform';
import { telemetry } from './telemetry.js';
import { v2Producer } from './v2.js';
import { planningWorker } from './planning.js';
import { observationWorker, inventoryWorker } from './refresh.js';
import { compatibleState } from './state.js';
import { availabilityObservation, retainedWorkAvailable } from './availability.js';

const httpUrl = z
  .string()
  .url()
  .refine((value) => {
    try {
      return ['http:', 'https:'].includes(new URL(value).protocol);
    } catch {
      return false;
    }
  }, 'Expected an HTTP or HTTPS URL');

export async function startFactory(
  environment: NodeJS.ProcessEnv,
  options: { metricsExportIntervalMs?: number } = {}
) {
  const configuration = z
    .object({
      FACTORY_AGENT_RECONCILIATION_LIMIT: z.coerce
        .number()
        .int()
        .min(0)
        .max(100)
        .default(defaultAgentReconciliationLimit),
      FACTORY_PROJECT: z.string().min(1),
      FACTORY_OTEL_ENDPOINT: z
        .string()
        .url()
        .refine((value) => /^https?:/.test(value))
        .optional(),
      FACTORY_T3_MCP_ENDPOINT: httpUrl.optional(),
      FACTORY_T3_OBSERVER_ORIGIN: httpUrl.optional(),
      FACTORY_T3_AUTH_BASE_DIR: z.string().startsWith('/').optional(),
      FACTORY_T3_MCP_AUTHORIZATION_FILE: z.string().startsWith('/').optional(),
      FACTORY_T3_CONNECT_ORIGIN: z
        .string()
        .url()
        .refine((value) => {
          const url = new URL(value);
          return (
            url.protocol === 'https:' &&
            !url.username &&
            !url.password &&
            url.pathname === '/' &&
            !url.search &&
            !url.hash
          );
        })
        .optional(),
      FACTORY_T3_PROJECT_ID: z.string().min(1),
      FACTORY_PR_BASE: z
        .string()
        .regex(/^[A-Za-z0-9][A-Za-z0-9/_.-]*$/)
        .default('main'),
      FACTORY_BASE: z.string().regex(/^[a-f0-9]{40}$/),
      // An operator override. Otherwise Factory follows T3's active runtime.
      FACTORY_T3_BINARY: z.string().startsWith('/').optional(),
      FACTORY_T3_HOME: z.string().startsWith('/').default(join(homedir(), '.t3')),
      FACTORY_STATE: z.string().startsWith('/'),
      FACTORY_HOST: z
        .string()
        .ip()
        .default('127.0.0.1')
        .refine(
          (host) =>
            host === '127.0.0.1' ||
            host === '::1' ||
            /^100\.(6[4-9]|[789]\d|1[01]\d|12[0-7])\./.test(host)
        ),
      FACTORY_PORT: z.coerce
        .number()
        .int()
        .min(0)
        .max(65535)
        .refine((port) => port === 0 || port >= 1024)
        .default(9400),
      FACTORY_PREREQUISITES: z
        .string()
        .default('[]')
        .transform((text) => JSON.parse(text))
        .pipe(
          z.array(
            z.object({
              issue: z.number().int().positive(),
              pr: z.number().int().positive(),
              commit: z.string().regex(/^[a-f0-9]{40}$/),
              context: z.string().optional(),
              owningThreadId: z.string().min(1).optional(),
            })
          )
        ),
    })
    .parse(environment);
  configuration.FACTORY_STATE = stateDirectory(configuration.FACTORY_STATE);
  await compatibleState(configuration.FACTORY_STATE);
  const project = resolve(configuration.FACTORY_PROJECT);
  const requests = new AbortController();
  const startupCleanup: Array<() => Promise<unknown>> = [];
  try {
    const observability = telemetry(
      configuration.FACTORY_OTEL_ENDPOINT,
      options.metricsExportIntervalMs
    );
    const observerRuntime = ManagedRuntime.make(
      Layer.mergeAll(
        observability,
        Layer.succeed(
          ObservationCheckpoints,
          sqliteObservationCheckpoints(configuration.FACTORY_STATE)
        )
      )
    );
    startupCleanup.push(() => observerRuntime.dispose());
    const github = githubRequests({
      project,
      directory: configuration.FACTORY_STATE,
      signal: requests.signal,
    });
    startupCleanup.push(() => github.drain());
    const stackRegistrationScope = await Effect.runPromise(Scope.make());
    const stackRegistrations = scheduledStackRegistrations(github, stackRegistrationScope);
    const closeStackRegistrations = () =>
      Effect.runPromise(Scope.close(stackRegistrationScope, Exit.void));
    startupCleanup.push(closeStackRegistrations);
    await command('git', ['cat-file', '-e', `${configuration.FACTORY_BASE}^{commit}`], project);
    const t3 = await startT3Runtime(configuration, project);
    const observerEndpoint = requireObserverEndpoint(configuration);
    const mcpAuthorization = startupMcpAuthorization(configuration, project, t3, observerRuntime);
    // Issue or renew the managed session before the startup permission probe reads it.
    await mcpAuthorization?.current(AbortSignal.timeout(15000)).catch(() => undefined);
    const { hosting, sourceControl, orchestration } = await observerRuntime.runPromise(
      Effect.all(
        {
          hosting: githubPermissionObservations(github.startupRead),
          sourceControl: gitPermissionObservations({
            project,
            base: configuration.FACTORY_BASE,
            branch: configuration.FACTORY_PR_BASE,
          }),
          orchestration: t3PermissionObservations({
            project,
            binary: t3.binary,
            mcpEndpoint: configuration.FACTORY_T3_MCP_ENDPOINT,
            mcpAuthorization,
            // A managed session may need a reissue after a 401 before the probe can answer.
            timeoutMs: configuration.FACTORY_T3_MCP_AUTHORIZATION_FILE ? 3000 : 15000,
          }),
        },
        { concurrency: 'unbounded' }
      ),
      { signal: requests.signal }
    );
    const permissions = assessPermissions({ ...hosting, ...sourceControl, ...orchestration });
    const missing = (permission: (typeof permissions.checks)[number]['permission']) =>
      permissions.checks.some(
        (check) => check.permission === permission && check.state === 'missing'
      );
    const observerOrigin = new URL(observerEndpoint).origin;
    const observerReport = (cause: unknown) => {
      void Effect.runPromise(
        Effect.logError(new Unavailable({ operation: 'background-t3-observation', cause }))
      );
    };
    const executionObservations = await t3Observations({
      run: (operation) => observerRuntime.runPromise(operation),
      origin: observerOrigin,
      checkpoints: await observerRuntime.runPromise(ObservationCheckpoints),
      credential: t3ObserverCredential({
        binary: t3.binary,
        project,
        directory: resolve(configuration.FACTORY_STATE, 'observer'),
        origin: observerOrigin,
        authBaseDir: configuration.FACTORY_T3_AUTH_BASE_DIR,
        report: observerReport,
      }),
      report: observerReport,
    });
    startupCleanup.push(() => executionObservations.close());
    const readyPrerequisites = (numbers?: readonly number[], observeAdmission?: ObserveAdmission) =>
      Effect.gen(function* () {
        const result: VerifiedPrerequisite[] = [];
        const state = yield* scheduleStore.read();
        const rebases = publishedRebases(state.actions ?? []);
        for (const admission of state.admissions) {
          if (numbers && !numbers.includes(admission.issue)) continue;
          const read = (yield* pool.job(admission.issue)).status();
          const job = yield* observeAdmission?.(admission, read) ?? read;
          const assertion = readyAssertion(job, rebases);
          if (assertion) result.push(assertion);
        }
        return result;
      });
    const metadataGithub = (args: readonly string[], signal?: AbortSignal) =>
      github(args, signal, 'background');
    let ciPolicyUrl: string | undefined;
    const scheduleStore = fileScheduleStore(configuration.FACTORY_STATE);
    const managedRebases = scheduleStore
      .read()
      .pipe(Effect.map((state) => publishedRebases(state.actions ?? [])));
    const ignoredCiChecks = scheduleStore
      .read()
      .pipe(Effect.map((state) => state.ignoredCiChecks ?? []));
    const ciSnapshot = (state: ScheduleState) => ({
      ignored: state.ignoredCiChecks ?? [],
      failures: ciFailureEvidence(state.actions ?? []),
      managedRebases: publishedRebases(state.actions ?? []),
      repairComparisons: currentCiRepairComparisons(state.actions ?? []),
    });
    const ciEvidence = scheduleStore.read().pipe(Effect.map(ciSnapshot));
    const observationStore = sqliteObservations(configuration.FACTORY_STATE);
    let retainedSchedule:
      | (() => Effect.Effect<
          import('@wallpaperdb/factory-capabilities/observe').ScheduleSnapshot,
          Unavailable
        >)
      | undefined;
    // The factory's own durable record of the pull requests it published. Read from
    // retained local state, so deciding admission never observes a job or GitHub.
    const publishedRecord = Effect.gen(function* () {
      if (!retainedSchedule)
        return yield* Effect.fail(
          new Unavailable({ operation: 'published-record', cause: 'Factory is starting' })
        );
      const { state, jobs } = yield* retainedSchedule();
      const rebases = publishedRebases(state.actions ?? []);
      return [
        ...jobs.flatMap((job) => readyAssertion(job, rebases) ?? []),
        ...configuration.FACTORY_PREREQUISITES,
      ];
    });
    let refreshObservations: (() => Effect.Effect<void, Unavailable>) | undefined;
    let automaticCycles = 0;
    let metadataAfterCycle = -1;
    const admissionEvidence = syncedAdmission({
      project,
      facts: Effect.map(observationStore.read(), (state) => ({
        facts: state.facts,
        complete: completedSync(state),
      })),
      published: publishedRecord,
      ci: Effect.map(scheduleStore.read(), ciSnapshot),
      now: systemTime.now(),
      refresh: () => refreshObservations?.() ?? Effect.void,
    });
    // Each sync is held as it completes, so admission never decides on one still reporting.
    let completedSyncs = 0;
    const syncStore: typeof observationStore = {
      ...observationStore,
      refresh: (value) =>
        observationStore.refresh(value).pipe(
          Effect.tap(() =>
            value.observedAt === undefined
              ? Effect.void
              : Effect.map(admissionEvidence.completed, () => {
                  completedSyncs++;
                })
          )
        ),
    };
    const githubConfig = (
      read: Parameters<typeof githubIssues>[0]['read'] = github,
      prerequisites = readyPrerequisites
    ): Parameters<typeof githubIssues>[0] => ({
      project,
      read,
      synced: admissionEvidence.current,
      registerStack: stackRegistrations.schedule,
      ignoredCiChecks,
      ciEvidence,
      ciRevision: scheduleStore.revision,
      recordCiFailure: (failure) =>
        Effect.map(
          retainCiFailure(scheduleStore, failure, {
            verifyCurrent: verifyCiRepairComparison(read, failure),
          }),
          ({ state }) => ciSnapshot(state)
        ),
      prBase: configuration.FACTORY_PR_BASE,
      base: configuration.FACTORY_BASE,
      prerequisites: configuration.FACTORY_PREREQUISITES,
      readyPrerequisites: prerequisites,
      managedRebases,
    });
    const reportingRuntime = ManagedRuntime.make(
      JobReportingLive.pipe(
        Layer.provideMerge(
          ReportingLive.pipe(Layer.provide(Layer.succeed(ReportingStore, observationStore)))
        ),
        Layer.provide(Layer.succeed(Time, systemTime))
      )
    );
    startupCleanup.push(() => reportingRuntime.dispose());
    const reporting = await reportingRuntime.runPromise(Reporting);
    const jobReporting = await reportingRuntime.runPromise(JobReporting);
    const jobDeps = (directory: string) =>
      Layer.mergeAll(
        Layer.succeed(Time, systemTime),
        Layer.succeed(JobReporting, jobReporting),
        Layer.succeed(JobStore, fileStore(directory)),
        Layer.succeed(Issues, githubIssues(githubConfig())),
        Layer.succeed(
          Execution,
          t3Execution({
            ignoredCiChecks,
            ciPolicyUrl: () => ciPolicyUrl,
            observations: executionObservations,
            project,
            prBase: configuration.FACTORY_PR_BASE,
            projectId: configuration.FACTORY_T3_PROJECT_ID,
            mcpEndpoint: configuration.FACTORY_T3_MCP_ENDPOINT,
            mcpAuthorization,
            binary: t3.binary,
          })
        )
      );
    const deps = jobDeps(configuration.FACTORY_STATE);
    const jobLayer = JobLive.pipe(
      Layer.provide(
        Layer.succeed(AgentReconciliationPolicy, {
          limit: configuration.FACTORY_AGENT_RECONCILIATION_LIMIT,
        })
      ),
      Layer.provide(deps)
    );
    const workers = new Map<string, ManagedRuntime.ManagedRuntime<Job, never>>();
    startupCleanup.push(async () => {
      const outcomes = await Promise.allSettled(
        [...workers.values()].map((worker) => worker.dispose())
      );
      const failures = outcomes.flatMap((outcome) =>
        outcome.status === 'rejected' ? [outcome.reason] : []
      );
      if (failures.length) throw new AggregateError(failures, 'Factory worker cleanup failed');
    });
    const legacy = await adoptLegacy(configuration.FACTORY_STATE, scheduleStore);
    const retained = await Effect.runPromise(
      sqliteLocalSnapshot(configuration.FACTORY_STATE).read()
    );
    restoreRetainedExecutionObservations(executionObservations, retained.entries);
    const legacyRoot = legacy?.issue;
    let rootIssue = legacyRoot;
    const pool: JobPool = {
      job: (issue, plannedAction) =>
        Effect.tryPromise({
          try: async () => {
            const state = await Effect.runPromise(scheduleStore.read());
            const admission = state.admissions.find((item) => item.issue === issue);
            const generation =
              admission?.generation ??
              (plannedAction
                ? (state.released ?? []).filter((item) => item.admission.issue === issue).length
                : 0);
            // An explicit admission only uses the legacy root if a durable intent already
            // owns it. A process-local allocation cannot identify its journal after restart.
            const explicit = plannedAction || admission?.actionId !== undefined;
            let root = legacyRoot;
            if (!explicit) {
              rootIssue ??= issue;
              root = rootIssue;
            }
            const journalDirectory = jobStateDirectory(
              configuration.FACTORY_STATE,
              issue,
              generation,
              root
            );
            let worker = workers.get(journalDirectory);
            if (!worker) {
              worker = ManagedRuntime.make(
                JobLive.pipe(
                  Layer.provide(
                    Layer.succeed(AgentReconciliationPolicy, {
                      limit: configuration.FACTORY_AGENT_RECONCILIATION_LIMIT,
                    })
                  ),
                  Layer.provide(jobDeps(journalDirectory))
                )
              );
              workers.set(journalDirectory, worker);
            }
            return worker.runPromise(Job);
          },
          catch: (cause) => new Unavailable({ operation: 'job-runtime', cause }),
        }),
    };

    const executionConfiguration = t3ExecutionConfiguration({
      project,
      binary: t3.binary,
      projectId: configuration.FACTORY_T3_PROJECT_ID,
      mcpEndpoint: configuration.FACTORY_T3_MCP_ENDPOINT,
      mcpAuthorization,
    });
    let executionCatalog:
      | import('@wallpaperdb/factory-capabilities/job').ExecutionCatalog
      | undefined;
    const refreshExecutionCatalog = Effect.flatMap(scheduleStore.read(), (state) =>
      executionConfiguration.catalog(state.execution)
    ).pipe(
      Effect.tap((value) =>
        Effect.sync(() => {
          executionCatalog = value;
        })
      ),
      Effect.asVoid,
      Effect.catch(() =>
        Effect.sync(() => {
          executionCatalog = undefined;
        })
      )
    );
    const rebaseHosting = githubRebaseHosting(github);
    const rebaseSource = gitRebaseSource(project);
    const schedulerDeps = Layer.mergeAll(
      CiRepairLive.pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.succeed(RebaseSource, rebaseSource),
            Layer.succeed(
              CiRepairChecks,
              ciRepairChecks(rebaseHosting, rebaseSource, ignoredCiChecks)
            ),
            Layer.succeed(
              CiRepairWorker,
              t3CiRepair({
                project,
                directory: resolve(configuration.FACTORY_STATE, 'managed-ci-repairs'),
                trustedBase: configuration.FACTORY_BASE,
                binary: t3.binary,
                projectId: configuration.FACTORY_T3_PROJECT_ID,
                mcpEndpoint: configuration.FACTORY_T3_MCP_ENDPOINT,
                mcpAuthorization,
                observations: executionObservations,
                readExecution: async () =>
                  (await Effect.runPromise(scheduleStore.read())).execution,
                ignoredChecks: ignoredCiChecks,
                policyUrl: () => ciPolicyUrl,
              })
            )
          )
        )
      ),
      ManagedRebaseLive.pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.succeed(RebaseSource, rebaseSource),
            Layer.succeed(RebaseHosting, rebaseHosting),
            Layer.succeed(
              RebaseResolver,
              t3RebaseResolver({
                project,
                directory: resolve(configuration.FACTORY_STATE, 'managed-conflicts'),
                binary: t3.binary,
                projectId: configuration.FACTORY_T3_PROJECT_ID,
                mcpEndpoint: configuration.FACTORY_T3_MCP_ENDPOINT,
                mcpAuthorization,
                observations: executionObservations,
                readExecution: async () =>
                  (await Effect.runPromise(scheduleStore.read())).execution,
                reconciliationLimit: configuration.FACTORY_AGENT_RECONCILIATION_LIMIT,
              })
            )
          )
        )
      ),
      Layer.succeed(ExecutionConfiguration, executionConfiguration),
      Layer.succeed(StartupPermissions, permissions),
      deps,
      PlanningSafetyLive.pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.succeed(PlanningSafetyStore, sqlitePlanningSafety(configuration.FACTORY_STATE)),
            Layer.succeed(Time, systemTime)
          )
        )
      ),
      Layer.succeed(ScheduleStore, scheduleStore),
      Layer.effect(
        ScheduleObservations,
        Effect.map(Observations, (observations) => ({
          ...sqliteScheduleObservations(configuration.FACTORY_STATE, systemTime),
          retained: () => observations.schedule(),
        }))
      ),
      Layer.succeed(JobPool, pool)
    );
    let planningDemand = () => {};
    const planner = t3Planner({
      readExecution: async () => (await runtime.runPromise(scheduleStore.read())).execution,
      automaticPolicy: {
        mayLaunch: () =>
          runtime.runPromise(Effect.flatMap(PlanningSafety, (safety) => safety.mayLaunch())),
        failed: (failure) =>
          runtime.runPromise(Effect.flatMap(PlanningSafety, (safety) => safety.failed(failure))),
      },
      mcpEndpoint: configuration.FACTORY_T3_MCP_ENDPOINT,
      mcpAuthorization,
      stateDirectory: resolve(configuration.FACTORY_STATE, 'planner'),
      project,
      binary: t3.binary,
      projectId: configuration.FACTORY_T3_PROJECT_ID,
    });
    const planningDeps = Layer.mergeAll(
      Layer.succeed(ScheduleStore, scheduleStore),
      Layer.effect(
        PlanningSource,
        Effect.map(Job, (job) => {
          // Scheduled planning observes current generations through the pool below.
          const source = githubPlanning(
            githubConfig(),
            { ...job, status: () => Effect.succeed({ kind: 'empty' as const }) },
            () =>
              Effect.map(scheduleStore.read(), (state) =>
                state.admissions.map((item) => item.issue)
              )
          );
          const read = () =>
            Effect.gen(function* () {
              yield* Effect.sync(() => planningDemand());
              const input = yield* source.read();
              const state = yield* scheduleStore.read();
              const jobs = [];
              for (const admission of state.admissions)
                jobs.push(yield* (yield* pool.job(admission.issue)).status());
              return {
                ...input,
                jobs,
                maximumSelections: Math.max(
                  0,
                  Math.min(
                    state.allowance === -1 ? Infinity : state.allowance - state.admissions.length,
                    state.concurrency === -1
                      ? Infinity
                      : state.concurrency - capacityOccupied({ state, jobs })
                  )
                ),
                actionPlan: state.actions,
                scheduleRevision: state.revision,
                admissions: state.admissions.map((a) => a.issue),
                paused: state.paused,
                capacity: { concurrency: state.concurrency, admission: state.allowance },
              };
            });
          // The planner runs right after a complete sync, so a cycle plans from the
          // freshest snapshot. A failed or partial sync stops that cycle's planning.
          const poll = () =>
            Effect.gen(function* () {
              if (!refreshObservations)
                return yield* Effect.fail(
                  new Unavailable({ operation: 'planning-discovery', cause: 'Factory is starting' })
                );
              // This sync also serves the cycle's metadata turn, so a cycle syncs once.
              const metadataTurn = metadataAfterCycle;
              metadataAfterCycle = automaticCycles;
              const before = completedSyncs;
              yield* refreshObservations().pipe(
                Effect.tapError(() =>
                  Effect.sync(() => {
                    metadataAfterCycle = metadataTurn;
                  })
                )
              );
              if (completedSyncs === before) {
                metadataAfterCycle = metadataTurn;
                return yield* Effect.fail(
                  new Unavailable({
                    operation: 'planning-discovery',
                    cause: (yield* observationStore.read()).error ?? 'Sync did not complete',
                  })
                );
              }
              return yield* read();
            });
          return { verify: source.verify, read, poll };
        })
      ),
      Layer.succeed(IPlanner, planner)
    ).pipe(Layer.provideMerge(jobLayer));
    const observationLayer = ObservationsLive.pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.succeed(Time, systemTime),
          Layer.succeed(Reporting, reporting),
          Layer.succeed(ObservationStore, syncStore),
          Layer.succeed(LocalSnapshot, sqliteLocalSnapshot(configuration.FACTORY_STATE)),
          Layer.succeed(
            ObservationSource,
            githubObservations(
              project,
              () =>
                Effect.map(scheduleStore.read(), (state) => state.admissions.map((a) => a.issue)),
              permissions.automationBlocked ? undefined : admissionEvidence.evaluate,
              metadataGithub,
              {
                directory: configuration.FACTORY_STATE,
                readIssues: !missing('issues-read'),
                readPullRequests: !missing('pull-requests-read'),
              }
            )
          )
        )
      )
    );
    const threadLayer = ThreadsLive.pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.succeed(Time, systemTime),
          Layer.succeed(LocalSnapshot, sqliteLocalSnapshot(configuration.FACTORY_STATE)),
          Layer.succeed(Reporting, reporting),
          Layer.succeed(ObservationStore, observationStore),
          Layer.succeed(ThreadStore, sqliteThreads(configuration.FACTORY_STATE)),
          Layer.succeed(
            ThreadSource,
            t3Metadata({
              binary: t3.binary,
              project,
              projectId: configuration.FACTORY_T3_PROJECT_ID,
              mcpEndpoint: configuration.FACTORY_T3_MCP_ENDPOINT,
              mcpAuthorization,
            })
          )
        )
      )
    );
    const coordination = SchedulerLive.pipe(
      Layer.provideMerge(
        AttemptsLive.pipe(
          Layer.provideMerge(
            PlanLive.pipe(
              Layer.provideMerge(PlanningDiscoveryLive.pipe(Layer.provideMerge(planningDeps)))
            )
          ),
          Layer.provide(
            Layer.succeed(AttemptStore, sqliteAttemptStore(configuration.FACTORY_STATE))
          )
        )
      ),
      Layer.provideMerge(schedulerDeps),
      Layer.provideMerge(observationLayer),
      Layer.provideMerge(threadLayer),
      Layer.provideMerge(observability)
    );
    const runtime = ManagedRuntime.make(
      ReconciliationResetLive.pipe(Layer.provideMerge(coordination)),
      { memoMap: observerRuntime.memoMap }
    );
    startupCleanup.push(() => runtime.dispose());
    const scheduler = await runtime.runPromise(Scheduler);
    const discovery = await runtime.runPromise(PlanningDiscovery);
    const planningSafety = await runtime.runPromise(PlanningSafety);
    const observations = await runtime.runPromise(Observations);
    retainedSchedule = observations.schedule;
    refreshObservations = observations.refresh;
    const threadService = await runtime.runPromise(Threads);
    const threads = {
      ...threadService,
      snapshot: () =>
        Effect.map(threadService.snapshot(), (value) => ({
          ...value,
          browserOrigin: configuration.FACTORY_T3_CONNECT_ORIGIN,
        })),
    };
    const inventory = inventoryWorker(() =>
      runtime.runPromise(threads.refresh().pipe(Effect.catch(Effect.logError)), {
        signal: requests.signal,
      })
    );
    startupCleanup.push(() => inventory.close());
    let observing: Promise<unknown> | undefined;
    let recoveringPlanner: Promise<unknown> | undefined;
    let metadataWaiting = false;
    const refreshes = observationWorker(() =>
      runtime.runPromise(
        Effect.all(
          [
            Effect.suspend(() => {
              if (
                missing('project-read') ||
                (missing('issues-read') && missing('pull-requests-read')) ||
                metadataAfterCycle === automaticCycles
              )
                return Effect.void;
              // One initial collection is allowed. Subsequent metadata must give
              // the automatic scheduler an opportunity before taking quota again.
              metadataAfterCycle = automaticCycles;
              // Reserve the next quota turn instead of losing it to the one-second scheduler.
              metadataWaiting = true;
              return Effect.tryPromise({
                try: (signal) => github.waitForCycle(signal),
                catch: (cause) => new Unavailable({ operation: 'metadata-quota', cause }),
              }).pipe(
                Effect.ensuring(
                  Effect.sync(() => {
                    metadataWaiting = false;
                  })
                ),
                Effect.andThen(observations.refresh())
              );
            }),
            refreshExecutionCatalog,
          ],
          { concurrency: 2 }
        ).pipe(Effect.asVoid, Effect.catch(Effect.logError)),
        { signal: requests.signal }
      )
    );
    startupCleanup.push(() => refreshes.close());
    planningDemand = refreshes.demand;
    const attempts = await planningWorker({
      attempts: await runtime.runPromise(Attempts),
      run: (effect) => runtime.runPromise(effect, { signal: requests.signal }),
    });
    startupCleanup.push(() => attempts.close());
    const plan = await runtime.runPromise(Plan);
    const v2 = await v2Producer({
      runSync: (effect) => runtime.runSync(effect),
      planner: await runtime.runPromise(IPlanner),
      directory: configuration.FACTORY_STATE,
      scopeId: `rafaeltab/wallpaperdb:${configuration.FACTORY_T3_PROJECT_ID}`,
      base: configuration.FACTORY_BASE,
      scheduler,
      planningSafety,
      read: () =>
        Effect.all({
          reconciliation: jobReporting.investigations?.() ?? Effect.succeed([]),
          executionCatalog: Effect.sync(() => executionCatalog),
          schedule: observations.schedule(),
          threads: threads.snapshot(),
          safety: planningSafety.status(),
          planningOwner: planner.ownership(false),
          planningActivity: plan.activity ? plan.activity() : Effect.succeed(undefined),
          planningVerification: plan.verification(),
          planningDiscovery: discovery.snapshot(),
        }).pipe(
          Effect.map(
            ({
              schedule,
              reconciliation,
              threads,
              safety,
              executionCatalog,
              planningOwner,
              planningActivity,
              planningVerification,
              planningDiscovery,
            }) => ({
              planningVerification,
              planningActivity,
              permissions,
              reconciliation,
              executionCatalog,
              ...schedule,
              planningDiscovery,
              coordinationIdle:
                !observing &&
                !recoveringPlanner &&
                attempts.isIdle() &&
                (!planningOwner || planningOwner.retired === true),
              state: safety.schedule,
              planningSafety: safety.planning,
              threads: { ...threads, browserOrigin: configuration.FACTORY_T3_CONNECT_ORIGIN },
            })
          )
        ),
      submitPlan: (parent) => attempts.submit(parent),
      observePlan: async (id) => (await attempts.observe(id))?.launch,
      run: (effect) => runtime.runPromise(effect, { signal: requests.signal }),
    });
    startupCleanup.push(() => v2.close());
    const run = <A>(effect: Effect.Effect<A, Unavailable>) =>
      runtime.runPromise(effect, { signal: requests.signal });
    const recovery = await runtime.runPromise(ReconciliationReset);
    const app = factoryServer(
      {
        ...v2.data,
        ciPolicy: { ignoredCiChecks, run },
        reconciliationReset: { ...recovery, run },
      },
      refreshes.client,
      { t3Mcp: mcpAuthorization && (() => mcpAuthorization.health()), t3Runtime: t3.status }
    );
    startupCleanup.push(() => app.close());
    const origin = await runtime.runPromise(
      Effect.tryPromise(() =>
        app.listen({ host: configuration.FACTORY_HOST, port: configuration.FACTORY_PORT })
      ).pipe(Effect.withSpan('factory.startup'))
    );
    ciPolicyUrl = new URL('/api/v2/ci-policy', origin).href;

    // Owned model deadlines and terminal cleanup continue independently of admissions
    // and quota-paced GitHub discovery. This worker can only reconcile an existing run.
    const plannerTimer = setInterval(() => {
      if (permissions.automationBlocked || recoveringPlanner) return;
      recoveringPlanner = runtime
        .runPromise(planner.reconcile(), { signal: requests.signal })
        .finally(() => {
          recoveringPlanner = undefined;
        });
      void recoveringPlanner.catch(() => undefined);
    }, 1000);
    startupCleanup.push(async () => {
      clearInterval(plannerTimer);
    });
    const observationTimer = setInterval(() => {
      if (observing || metadataWaiting || !github.cycleReady()) return;
      automaticCycles++;
      observing = runtime
        .runPromise(
          scheduler.tick(configuration.FACTORY_BASE).pipe(
            Effect.tap((snapshot) =>
              configuration.FACTORY_OTEL_ENDPOINT
                ? availabilityObservation(
                    !permissions.automationBlocked && retainedWorkAvailable(snapshot)
                  )
                : Effect.void
            ),
            Effect.catch((error) =>
              (configuration.FACTORY_OTEL_ENDPOINT
                ? availabilityObservation(false)
                : Effect.void
              ).pipe(Effect.andThen(Effect.logError(error)))
            )
          ),
          {
            signal: requests.signal,
          }
        )
        .finally(() => {
          observing = undefined;
        });
      void observing.catch(() => undefined);
    }, 1000);
    startupCleanup.push(async () => {
      clearInterval(observationTimer);
    });
    let closing: Promise<void> | undefined;
    const close = () =>
      (closing ??= (async () => {
        clearInterval(observationTimer);
        clearInterval(plannerTimer);
        // Reserve the remaining shutdown budget for bounded exporter disposal.
        const deadline = setTimeout(() => {
          requests.abort();
          app.server.closeAllConnections();
        }, 3000);
        try {
          await app.close();
        } finally {
          try {
            await Promise.allSettled([
              v2.close(),
              attempts.close(),
              observing,
              recoveringPlanner,
              refreshes.close(),
              inventory.close(),
              executionObservations.close(),
            ]);
            // Publishers have stopped submitting attempts. Give those still
            // running the remainder of the shared shutdown deadline.
            await Effect.runPromise(stackRegistrations.drain, {
              signal: requests.signal,
            }).catch(() => undefined);
          } finally {
            clearTimeout(deadline);
            requests.abort();
            await Promise.allSettled([
              closeStackRegistrations(),
              github.drain(),
              runtime.dispose(),
              observerRuntime.dispose(),
              ...[...workers.values()].map((worker) => worker.dispose()),
            ]);
            await reportingRuntime.dispose();
          }
        }
      })());
    startupCleanup.length = 0;
    return {
      app,
      close,
      schedule: () =>
        run(
          Effect.all({ schedule: observations.schedule(), threads: threads.snapshot() }).pipe(
            Effect.map(({ schedule, threads }) => ({ ...schedule, threads }))
          )
        ),
      configure: (command: Parameters<Scheduler['configure']>[0]) =>
        run(scheduler.configure(command)),
      start: (issue: number) =>
        run(scheduler.start({ issue, context: '', base: configuration.FACTORY_BASE })),
      submitPreview: () => attempts.submit(),
      observePreview: (id: string) => attempts.observe(id),
    };
  } catch (cause) {
    requests.abort();
    const failures: unknown[] = [];
    for (const release of startupCleanup.reverse()) {
      try {
        await release();
      } catch (error) {
        failures.push(error);
      }
    }
    if (failures.length)
      throw new AggregateError([cause, ...failures], 'Factory startup and resource cleanup failed');
    throw cause;
  }
}

/** Traces session issuing and revocation; their errors carry no credentials. */
function tracedMcpSessionIssuer(
  issuer: McpSessionIssuer,
  run: <A, E>(operation: Effect.Effect<A, E>) => Promise<Exit.Exit<A, E>>
): McpSessionIssuer {
  // A failed operation fails its span; its errors carry no credentials.
  const traced = async <A>(name: string, operation: () => Promise<A>) => {
    const exit = await run(
      Effect.tryPromise({ try: operation, catch: (error) => error }).pipe(Effect.withSpan(name))
    );
    if (Exit.isSuccess(exit)) return exit.value;
    throw Cause.squash(exit.cause);
  };
  return {
    issue: (clientId) => traced('factory.t3.mcp-session.issue', () => issuer.issue(clientId)),
    revoke: (token) => traced('factory.t3.mcp-session.revoke', () => issuer.revoke(token)),
  };
}

async function startT3Runtime(
  configuration: { FACTORY_T3_HOME: string; FACTORY_T3_BINARY?: string },
  project: string
) {
  const t3 = t3Runtime({
    home: configuration.FACTORY_T3_HOME,
    override: configuration.FACTORY_T3_BINARY,
    compatible: async (binary) => {
      const help = await command(binary, ['thread', 'start', '--help'], project);
      return help.includes('--worktree') && help.includes('--model');
    },
  });
  if (t3.pinsVersion)
    await Effect.runPromise(
      Effect.logWarning('FACTORY_T3_BINARY pins one T3 version; T3 updates will not apply', {
        path: configuration.FACTORY_T3_BINARY,
      })
    );
  try {
    await t3.binary();
  } catch (error) {
    // Factory starts without a usable T3 runtime and reports it through /health, so an
    // operator or a T3 update can repair it without a crash loop.
    if (!(error instanceof T3RuntimeUnavailable)) throw error;
    await Effect.runPromise(
      Effect.logError('T3 runtime unavailable at startup', {
        reason: error.reason,
        path: error.path,
        cause: error.cause ?? error,
      })
    );
  }
  return t3;
}

/** A configured authorization file, else a managed session for a configured MCP endpoint. */
function startupMcpAuthorization(
  configuration: {
    FACTORY_T3_MCP_AUTHORIZATION_FILE?: string;
    FACTORY_T3_MCP_ENDPOINT?: string;
    FACTORY_T3_AUTH_BASE_DIR?: string;
    FACTORY_STATE: string;
  },
  project: string,
  t3: ReturnType<typeof t3Runtime>,
  observerRuntime: {
    runPromise: <A, E>(operation: Effect.Effect<A, E>) => Promise<A>;
    runPromiseExit: <A, E>(operation: Effect.Effect<A, E>) => Promise<Exit.Exit<A, E>>;
  }
) {
  if (configuration.FACTORY_T3_MCP_AUTHORIZATION_FILE)
    return fileMcpAuthorization(configuration.FACTORY_T3_MCP_AUTHORIZATION_FILE);
  if (!configuration.FACTORY_T3_MCP_ENDPOINT) return undefined;
  return managedMcpAuthorization({
    directory: resolve(configuration.FACTORY_STATE, 'mcp'),
    endpoint: configuration.FACTORY_T3_MCP_ENDPOINT,
    authBaseDir: configuration.FACTORY_T3_AUTH_BASE_DIR,
    issuer: tracedMcpSessionIssuer(
      t3McpSessionIssuer({
        binary: t3.binary,
        project,
        endpoint: configuration.FACTORY_T3_MCP_ENDPOINT,
        authBaseDir: configuration.FACTORY_T3_AUTH_BASE_DIR,
      }),
      (operation) => observerRuntime.runPromiseExit(operation)
    ),
    report: (cause) => {
      void observerRuntime.runPromise(
        Effect.logError(new Unavailable({ operation: 't3-mcp-credential', cause }))
      );
    },
  });
}

function requireObserverEndpoint(configuration: {
  FACTORY_T3_OBSERVER_ORIGIN?: string;
  FACTORY_T3_MCP_ENDPOINT?: string;
}) {
  const endpoint =
    configuration.FACTORY_T3_OBSERVER_ORIGIN ?? configuration.FACTORY_T3_MCP_ENDPOINT;
  if (!endpoint) throw new Error('Configure FACTORY_T3_OBSERVER_ORIGIN or FACTORY_T3_MCP_ENDPOINT');
  return endpoint;
}

function restoreRetainedExecutionObservations(
  observations: Pick<T3Observations, 'retainJob' | 'retainForIssue'>,
  entries: readonly LocalWork[]
) {
  for (const { intent, control } of entries) {
    if (!intent) continue;
    observations.retainJob(intent.issue, intent.id, control.ownership?.threadId);
    if (control.manualRepair?.threadId)
      observations.retainForIssue(intent.issue, control.manualRepair.threadId);
  }
}

/** Whether the stored facts are one complete sync rather than a sync still reporting. */
function completedSync(state: { startedAt?: number; observedAt?: number }) {
  return state.observedAt !== undefined && (state.startedAt ?? 0) <= state.observedAt;
}

function readyAssertion(
  status: Status,
  rebases: ReturnType<typeof publishedRebases>
): VerifiedPrerequisite | null {
  if (status.kind !== 'job') return null;
  const pr = status.prerequisite;
  if (!pr) {
    // An independently reviewed implementation can publish before its status
    // observer saves ready CI. The managed rebase records the prior head's checks.
    const receipt = status.publication;
    if (
      !receipt ||
      !rebases.some(
        (rebase) =>
          rebase.pr === receipt.pr &&
          rebase.branch === status.intent.branch &&
          rebase.previousHead === receipt.commit
      )
    )
      return null;
    return {
      issue: status.intent.issue,
      pr: receipt.pr,
      commit: receipt.commit,
      branch: status.intent.branch,
    };
  }
  return {
    issue: status.intent.issue,
    pr: Number(pr.url.split('/').at(-1)),
    commit: pr.commit,
    parent: pr.parent ?? status.intent.base,
    branch: status.intent.branch,
    prBase: pr.base ?? status.intent.prBase,
    reviewedCommit: pr.reviewedCommit,
    context: status.intent.context,
    owningThreadId: status.execution.kind === 'found' ? status.execution.threadId : undefined,
  };
}

async function adoptLegacy(directory: string, scheduleStore: ScheduleStore) {
  const legacy = await Effect.runPromise(fileStore(directory).read());
  if (legacy) {
    const state = await Effect.runPromise(scheduleStore.read());
    if (
      !state.admissions.some((a) => a.issue === legacy.issue) &&
      !state.released?.some((item) => item.jobId === legacy.id)
    )
      await Effect.runPromise(
        scheduleStore.save({
          ...state,
          revision: state.revision + 1,
          admissions: [
            ...state.admissions,
            {
              issue: legacy.issue,
              base: legacy.base,
              context: legacy.context,
              prBase: legacy.prBase,
              prerequisiteEvidence: legacy.prerequisiteEvidence,
            },
          ],
        })
      );
  }
  return legacy;
}
