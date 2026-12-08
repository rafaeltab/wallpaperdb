import {
  ManagedRebase,
  RebaseSource,
  rebaseLineage,
  type CheckEvidence,
  type RebaseOutcome,
} from '../src/capabilities/rebase/index.js';
import { controlledPlanningSafetyLayer } from './fixtures/planning-safety.js';
import { Time, ExecutionConfiguration } from '../src/capabilities/job/index.js';
import { Effect, Layer, ManagedRuntime, Deferred } from 'effect';
import { expect, it, vi } from 'vitest';
import {
  PlanLive,
  PlanningDiscovery,
  PlanningDiscoveryLive,
  Plan,
  PlanningSource,
  IPlanner,
  Scheduler,
  SchedulerLive,
  CiRepair,
  CiRepairChecks,
  ciRepairChecks,
  CiRepairLive,
  CiRepairWorker,
  ciFailureEvidence,
  currentCiRepairComparisons,
  retainCiFailure,
  capacityOccupied,
  type ActionRecord,
  StartupPermissions,
  assessPermissions,
  publishedRebases,
  type PermissionObservations,
  ScheduleStore,
  ScheduleObservations,
  JobPool,
  type PlanningIssue,
  type ImplementationAction,
  type ProposedAction,
  type ScheduleState,
  type ScheduleStatus,
} from '../src/capabilities/plan/index.js';
import {
  Unavailable,
  Issues,
  type Intent,
  type Job,
  type Status,
} from '../src/capabilities/job/index.js';
import { controlledScheduleStore } from './fixtures/schedule-store.js';
import { capabilityTests } from './helpers/tags.js';
const base = 'a'.repeat(40);
const issue = (number: number): PlanningIssue => ({
  number,
  url: `https://github.com/rafaeltab/wallpaperdb/issues/${number}`,
  title: 'Fix browse',
  body: 'Requirements',
  author: 'rafaeltab',
  open: true,
  labels: ['ready-for-agent'],
  comments: [],
  blockers: [],
  parents: [],
  blockersReady: true,
  prerequisiteEvidence: '',
});
function fixture(
  hooks?: { read: () => void; propose: (deadline?: number) => void },
  permissions: PermissionObservations = {},
  rebase?: ManagedRebase,
  repair?: CiRepair
) {
  const persisted = controlledScheduleStore((issue, generation) => {
    const status = statuses.get(issue);
    return status?.kind === 'job' && (status.intent.generation ?? 0) === generation
      ? {
          jobId: status.intent.id,
          revision: status.controlRevision ?? 0,
          cancelled: status.delivery?.activity === 'cancelled',
          release: () => {
            statuses.set(issue, { ...status, controlRevision: (status.controlRevision ?? 0) + 1 });
          },
        }
      : undefined;
  });
  let failSelection = false;
  let now = 0;
  let scheduleReads = 0;
  let beforeRelease: (() => Effect.Effect<void>) | undefined;
  let beforeSave: ((next: ScheduleState) => Effect.Effect<void>) | undefined;
  const store = {
    ...persisted,
    read: () =>
      Effect.sync(() => {
        scheduleReads += 1;
      }).pipe(Effect.andThen(persisted.read())),
    save: (
      next: import('../src/capabilities/plan/index.js').ScheduleState,
      guards?: Parameters<import('../src/capabilities/plan/index.js').ScheduleStore['save']>[1]
    ) =>
      failSelection && next.cycle?.selected !== undefined
        ? Effect.fail(
            new Unavailable({ operation: 'controlled-selection-persistence', cause: null })
          )
        : Effect.gen(function* () {
            if (beforeSave) yield* beforeSave(next);
            if (next.released?.length && beforeRelease) yield* beforeRelease();
            return yield* persisted.save(next, guards);
          }),
  };
  let explicit: readonly ProposedAction[] | undefined;
  let legacySelection: number | undefined;
  let onVerify = () => {};
  let availableCode: import('../src/capabilities/plan/index.js').PlanningInput['availableCode'];
  let publicationSources: import('../src/capabilities/plan/index.js').PlanningInput['publicationSources'];
  let basePullRequest: number | undefined;
  let observedBase: { open: boolean; head: string } | undefined;
  const observedBasePullRequests: number[] = [];
  let inspectGate: (...args: Parameters<Issues['inspect']>) => Effect.Effect<void> = () =>
    Effect.void;
  let statusGate: (issue: number) => Effect.Effect<void, Unavailable> = () => Effect.void;
  let captureBeforeStatusGate: (issue: number) => boolean = () => false;
  let launchGate: (issue: number) => Effect.Effect<void, Unavailable> = () => Effect.void;
  let publicationRead: (issue: number) => Effect.Effect<void> = () => Effect.void;
  let observePlan:
    | ((input: import('../src/capabilities/plan/index.js').PlanningInput) => void)
    | undefined;
  let planGate: Effect.Effect<void> = Effect.void;
  const proposals = new Map<string, import('../src/capabilities/plan/index.js').Proposal>();
  const preparationDecisions: boolean[] = [];
  const snapshot = () => Effect.runSync(store.read());
  const preparations: number[] = [];
  let recoveries: NonNullable<ScheduleStatus['recoveries']> = [];
  let recoveryGate: Effect.Effect<void> = Effect.void;
  let readRecoveries = () => recoveryGate.pipe(Effect.andThen(Effect.sync(() => recoveries)));
  let retainedBranches: readonly string[] = [];
  let prepared = false;
  let reconciliation: () => void = () => {};
  let duringPlan: (() => void) | undefined;
  const statuses = new Map<number, Status>();
  const launches: number[] = [];
  const rejectedStarts = new Set<number>();
  const occupiedStarts = new Map<number, { kind: 'occupied'; launchDeferred?: true }>();
  const unclaimedIntents = new Map<number, Intent>();
  const resumed: number[] = [];
  const jobs = new Map<number, Job>();
  const pool: JobPool = {
    job: (number) =>
      Effect.sync(() => {
        let job = jobs.get(number);
        if (!job) {
          job = {
            retry: () => Effect.die('Unexpected fresh retry in this fixture'),
            rejectUnclaimedLaunch: (actionId) =>
              Effect.sync(() => {
                const intent = unclaimedIntents.get(number);
                return intent?.actionId === actionId ? intent : undefined;
              }),
            readPublication: (actionId) =>
              Effect.sync(() => {
                const status = statuses.get(number);
                return status?.kind === 'job' && status.intent.actionId === actionId
                  ? status.publication
                  : undefined;
              }).pipe(Effect.tap(() => publicationRead(number))),
            status: () =>
              Effect.suspend(() => {
                const read = Effect.sync<Status>(() => statuses.get(number) ?? { kind: 'empty' });
                return captureBeforeStatusGate(number)
                  ? read.pipe(Effect.tap(() => statusGate(number)))
                  : statusGate(number).pipe(Effect.andThen(read));
              }),
            start: (command) =>
              Effect.sync(() => {
                const prior = statuses.get(number);
                if (
                  prior?.kind === 'job' &&
                  (prior.intent.generation ?? 0) === (command.generation ?? 0)
                )
                  return { kind: 'occupied' as const };
                if (rejectedStarts.has(number)) return { kind: 'rejected' as const };
                const occupied = occupiedStarts.get(number);
                if (occupied) return occupied;
                const unclaimed = unclaimedIntents.get(number);
                if (unclaimed && (unclaimed.generation ?? 0) === (command.generation ?? 0))
                  return { kind: 'occupied' as const };
                launches.push(number);
                const status: Status = {
                  kind: 'job',
                  controlRevision: 0,
                  intent: {
                    ...command,
                    id: command.generation ? `${number}:${command.generation}` : String(number),
                    issueUrl: issue(number).url,
                    branch: `factory/${number}`,
                    createdAt: 0,
                    expectedStage: 'implementation',
                  },
                  elapsedMs: 0,
                  execution: { kind: 'absent' },
                };
                statuses.set(number, status);
                return status;
              }).pipe(Effect.tap(() => launchGate(number))),
            resume: () =>
              Effect.sync(() => {
                resumed.push(number);
                const status = statuses.get(number);
                if (status?.kind !== 'job') return { kind: 'rejected' as const };
                const result = {
                  ...status,
                  delivery: {
                    stage: 'implementation' as const,
                    commit: base,
                    ready: false,
                    landed: false,
                    active: true,
                  },
                };
                statuses.set(number, result);
                return result;
              }),
            cancel: () =>
              Effect.sync(() => {
                const status = statuses.get(number);
                if (status?.kind !== 'job') return { kind: 'rejected' as const };
                const result = {
                  ...status,
                  delivery: {
                    stage: 'implementation' as const,
                    commit: base,
                    ready: false,
                    landed: false,
                    active: false,
                    activity: 'cancelled' as const,
                  },
                };
                statuses.set(number, result);
                return result;
              }),
          };
          jobs.set(number, job);
        }
        return job;
      }),
  };
  const published: ScheduleStatus[] = [];
  let discoveryFailed = false;
  let publicationFailed = false;
  let issues = [1, 2, 3, 4].map(issue);
  const source = {
    verify: () => Effect.sync(onVerify).pipe(Effect.as(undefined)),
    read: () =>
      discoveryFailed
        ? Effect.fail(new Unavailable({ operation: 'controlled-discovery', cause: 'offline' }))
        : Effect.sync(() => {
            hooks?.read();
            return {
              issues,
              availableCode,
              publicationSources,
              job: { kind: 'empty' as const },
              jobs: [...statuses.values()],
              scheduleRevision: snapshot().revision,
              admissions: snapshot().admissions.map((a) => a.issue),
              paused: snapshot().paused,
              capacity: { concurrency: snapshot().concurrency, admission: snapshot().allowance },
            };
          }),
  };
  const deps = Layer.mergeAll(
    Layer.succeed(Time, { now: () => Effect.succeed(1234) }),
    Layer.succeed(ExecutionConfiguration, {
      catalog: () =>
        Effect.succeed({
          providers: [
            {
              id: 'codex',
              models: [
                { id: 'gpt-6.1-sol', efforts: ['high'], modes: ['standard', 'fast'] },
                { id: 'gpt-6.2-sol', efforts: ['high'], modes: ['standard', 'fast'] },
                { id: 'standard-only', efforts: ['high'], modes: ['standard'] },
              ],
              permissionLevels: ['auto', 'full-access'],
            },
            {
              id: 'claudeAgent',
              models: [
                { id: 'claude-opus-5-5', efforts: ['max'], modes: ['fast'], ultracode: true },
                { id: 'claude-haiku-5-5', efforts: [], modes: [] },
              ],
              permissionLevels: ['full-access'],
            },
          ],
        }),
    }),
    Layer.succeed(ScheduleObservations, {
      publish: (value) =>
        publicationFailed
          ? Effect.fail(
              new Unavailable({ operation: 'controlled-publication', cause: 'storage unavailable' })
            )
          : Effect.sync(() => {
              published.push(value);
            }),
    }),
    Layer.succeed(Issues, {
      recoveries: () => readRecoveries(),
      retainedPublicationPending: (branches) =>
        Effect.sync(() => branches.some((branch) => retainedBranches.includes(branch))),
      reconcile: () => Effect.sync(() => reconciliation()),
      prepare: (number, authorize) =>
        Effect.gen(function* () {
          if (authorize) preparationDecisions.push(yield* authorize(number));
          preparations.push(number);
          if (prepared)
            issues = issues.map((i) =>
              i.number === number
                ? {
                    ...i,
                    blockersReady: true,
                    joinRequired: false,
                    prerequisite: {
                      base: 'b'.repeat(40),
                      prBase: 'factory/C',
                      evidence: 'CI verified join',
                    },
                  }
                : i
            );
        }),
      observeImplementationBase: (pr) =>
        Effect.sync(() => {
          observedBasePullRequests.push(pr);
          return {
            branch: 'factory/issue-4',
            ...(observedBase ?? { open: true, head: base }),
          };
        }),
      inspect: (number, candidate) =>
        inspectGate(number, candidate).pipe(
          Effect.andThen(
            Effect.sync(() => {
              const candidate = issues.find((i) => i.number === number);
              return {
                selectionBase: base,
                open: candidate?.open ?? false,
                author: candidate?.author ?? '',
                labels: candidate?.labels ?? [],
                blockers: candidate?.blockers ?? [],
                blockersReady: candidate?.blockersReady ?? false,
                joinRequired: candidate?.joinRequired,
                url: issue(number).url,
                prerequisite:
                  (candidate?.prerequisite
                    ? { ...candidate.prerequisite, pullRequest: basePullRequest }
                    : undefined) ??
                  (candidate?.blockersReady ? { base, prBase: 'main', evidence: '[]' } : undefined),
              };
            })
          )
        ),
      pullRequest: () => Effect.succeed({ kind: 'absent' as const }),
    }),
    Layer.succeed(ScheduleStore, store),
    Layer.succeed(JobPool, pool),
    Layer.succeed(PlanningSource, source),
    Layer.succeed(IPlanner, {
      ownership: () => Effect.succeed(undefined),
      propose: (_input, attempt) =>
        Effect.gen(function* () {
          const retained = attempt?.requestId ? proposals.get(attempt.requestId) : undefined;
          if (retained) return retained;
          yield* attempt?.prepared ?? Effect.void;
          hooks?.propose(attempt?.deadline);
          duringPlan?.();
          yield* planGate;
          observePlan?.(_input);
          if (legacySelection !== undefined)
            return {
              selected: [
                {
                  issue: legacySelection,
                  reason: 'Join implicitly',
                  includeCodeFromIssues: [3, 4],
                },
              ],
              deferred: [],
            };
          if (explicit) return { selected: [], deferred: [], additions: explicit };
          const additions = issues
            .filter(
              (i) =>
                i.blockersReady &&
                !i.joinRequired &&
                !_input.admissions?.includes(i.number) &&
                !i.blockers.some((number) =>
                  _input.jobs?.some(
                    (job) =>
                      job.kind === 'job' &&
                      job.intent.issue === number &&
                      !job.delivery?.ready &&
                      !job.delivery?.landed
                  )
                )
            )
            .slice(0, _input.maximumSelections)
            .map((i) =>
              implementationAction(`work-${i.number}-${attempt?.requestId ?? 'preview'}`, i.number)
            );
          const proposal = { selected: [], additions, deferred: [] };
          if (attempt?.requestId) proposals.set(attempt.requestId, proposal);
          return proposal;
        }),
    })
  );
  const discoveryDeps = PlanningDiscoveryLive.pipe(Layer.provideMerge(deps));
  const layers = SchedulerLive.pipe(
    Layer.provide(rebase ? Layer.succeed(ManagedRebase, rebase) : Layer.empty),
    Layer.provide(repair ? Layer.succeed(CiRepair, repair) : Layer.empty),
    Layer.provide(Layer.succeed(StartupPermissions, assessPermissions(permissions))),
    Layer.provide(controlledPlanningSafetyLayer),
    Layer.provide(Layer.succeed(Time, { now: () => Effect.sync(() => now) })),
    Layer.provideMerge(PlanLive.pipe(Layer.provideMerge(discoveryDeps))),
    Layer.provide(discoveryDeps)
  );
  let runtime = ManagedRuntime.make(layers);
  return {
    get runtime() {
      return runtime;
    },
    setTime: (value: number) => {
      now = value;
    },
    reopen: async () => {
      await runtime.dispose();
      runtime = ManagedRuntime.make(layers);
    },
    setRecoveries: (values: NonNullable<ScheduleStatus['recoveries']>) => {
      recoveries = values;
    },
    readRecoveries: (read: typeof readRecoveries) => {
      readRecoveries = read;
    },
    gateRecoveries: (gate: Effect.Effect<void>) => {
      recoveryGate = gate;
    },
    afterPublicationRead: (work: typeof publicationRead) => {
      publicationRead = work;
    },
    captureStatusBeforeGate: (capture: typeof captureBeforeStatusGate) => {
      captureBeforeStatusGate = capture;
    },
    rejectStart: (number: number) => {
      rejectedStarts.add(number);
    },
    occupyStart: (number: number, launchDeferred: boolean) => {
      occupiedStarts.set(number, {
        kind: 'occupied',
        ...(launchDeferred && { launchDeferred: true }),
      });
    },
    retainUnclaimedIntent: (intent: Intent) => {
      unclaimedIntents.set(intent.issue, intent);
    },
    retainPublicationBranches: (branches: readonly string[]) => {
      retainedBranches = branches;
    },
    beforeRelease: (work: () => Effect.Effect<void>) => {
      beforeRelease = work;
    },
    beforeSave: (work: (next: ScheduleState) => Effect.Effect<void>) => {
      beforeSave = work;
    },
    proposeLegacySelection: (number: number) => {
      legacySelection = number;
    },
    retainSelection: (...selected: readonly { issue: number; blockers?: readonly number[] }[]) => {
      const current = snapshot();
      return Effect.runPromise(
        store.save({
          ...current,
          revision: current.revision + 1,
          cycle: {
            requestId: 'pre-cutover-selection',
            startedAt: 0,
            concurrency: current.concurrency,
            allowance: current.allowance,
            selected: selected.map(({ issue, blockers }) => ({
              issue,
              reason: 'Accepted before cutover',
              includeCodeFromIssues: blockers ?? [],
            })),
          },
        })
      );
    },
    proposeActions: (value: readonly ProposedAction[]) => {
      explicit = value;
    },
    setAvailableCode: (code: typeof availableCode, selectedPr: number) => {
      availableCode = code;
      basePullRequest = selectedPr;
    },
    duringVerification: (callback: () => void) => {
      onVerify = callback;
    },
    setPublicationSources: (value: typeof publicationSources) => {
      publicationSources = value;
    },
    setObservedBase: (value: typeof observedBase) => {
      observedBase = value;
    },
    observedBasePullRequests,
    gateStatus: (gate: typeof statusGate) => {
      statusGate = gate;
    },
    gateInspection: (gate: typeof inspectGate) => {
      inspectGate = gate;
    },
    gateLaunch: (gate: typeof launchGate) => {
      launchGate = gate;
    },
    observePlan: (observe: typeof observePlan) => {
      observePlan = observe;
    },
    statuses,
    published,
    preparationDecisions,
    gatePlan: (gate: Effect.Effect<void>) => {
      planGate = gate;
    },
    failSelectedPersistence: (value: boolean) => {
      failSelection = value;
    },
    failDiscovery: () => {
      discoveryFailed = true;
    },
    failPublication: () => {
      publicationFailed = true;
    },
    launches,
    resumed,
    preparations,
    onReconcile: (callback: () => void) => {
      reconciliation = callback;
    },
    prepareSucceeds: () => {
      prepared = true;
    },
    setIssues: (next: PlanningIssue[]) => {
      issues = next;
    },
    run: <A>(
      f: (s: Scheduler) => Effect.Effect<A, import('../src/capabilities/job/index.js').Unavailable>
    ) => runtime.runPromise(Effect.flatMap(Scheduler, f)),
    snapshot,
    scheduleReads: () => scheduleReads,
    store,
    duringPlan: (callback: () => void) => {
      duringPlan = callback;
    },
  };
}
it(
  'blocks work on a confirmed denial while retaining read-only access and controls',
  capabilityTests,
  async () => {
    const f = fixture(undefined, { 'issues-read': 'granted', 'pull-requests-read': 'missing' });
    try {
      expect(await f.run((s) => s.start({ issue: 1, base, context: '' }))).toEqual({
        kind: 'rejected',
      });
      expect(await f.run((s) => s.authorizeRecovery(1))).toBe(false);
      expect((await f.run((s) => s.tick(base))).jobs).toEqual([]);
      const { state } = await f.run((s) => s.status());
      expect(state.admissions).toEqual([]);
      expect(
        await f.run((s) =>
          s.configure({
            revision: state.revision,
            paused: false,
            concurrency: 2,
            allowance: 2,
          })
        )
      ).toBe('saved');
      expect(f.preparations).toEqual([]);
      expect(f.launches).toEqual([]);
    } finally {
      await f.runtime.dispose();
    }
  }
);

it(
  'reserves the initial distinct allowance and does not launch twice under repeated events',
  capabilityTests,
  async () => {
    const f = fixture();
    try {
      await f.run((s) => s.tick(base));
      await f.run((s) => s.tick(base));
      expect(f.launches).toEqual([1]);
      expect(f.snapshot().admissions.map((a) => a.issue)).toEqual([1]);
    } finally {
      await f.runtime.dispose();
    }
  }
);

it.each(['unlabelled', 'omitted'] as const)(
  'preserves admitted work when its issue is %s in the ready pool',
  capabilityTests,
  async (representation) => {
    const f = fixture();
    try {
      await f.run((s) =>
        s.configure({ revision: -1, concurrency: 1, allowance: -1, paused: false })
      );
      await f.run((s) => s.tick(base));
      const first = f.statuses.get(1);
      const admissions = f.snapshot().admissions;
      expect(f.launches).toEqual([1]);
      f.setIssues([
        ...(representation === 'unlabelled' ? [{ ...issue(1), labels: [] }] : []),
        { ...issue(2), labels: [] },
        issue(3),
      ]);
      const observed = await f.run((s) => s.tick(base));
      expect(observed.jobs).toEqual([first]);
      expect(f.statuses.get(1)).toEqual(first);
      expect(f.snapshot().admissions).toEqual(admissions);
      expect(f.launches).toEqual([1]);
      expect(f.resumed).toEqual([]);
    } finally {
      await f.runtime.dispose();
    }
  }
);

it.each(['ready', 'landed'] as const)(
  'refills a %s slot while two other jobs continue and retains CI waits',
  capabilityTests,
  async (outcome) => {
    const f = fixture();
    try {
      await f.run((s) =>
        s.configure({ revision: -1, concurrency: 3, allowance: -1, paused: false })
      );
      await f.run((s) => s.tick(base));
      expect(f.launches).toEqual([1, 2, 3]);
      const first = f.statuses.get(1);
      if (first?.kind !== 'job') throw new Error('Missing first job');
      f.statuses.set(1, {
        ...first,
        delivery: {
          stage: 'ci',
          commit: base,
          ready: outcome === 'ready',
          landed: outcome === 'landed',
        },
      });
      await f.run((s) => s.tick(base));
      expect(f.launches).toEqual([1, 2, 3, 4]);
    } finally {
      await f.runtime.dispose();
    }
  }
);
it(
  'releases a parked slot without satisfying its dependent and admits unrelated work',
  capabilityTests,
  async () => {
    const f = fixture();
    try {
      await f.run((s) =>
        s.configure({ revision: -1, concurrency: 1, allowance: -1, paused: false })
      );
      await f.run((s) => s.tick(base));
      const first = f.statuses.get(1);
      if (first?.kind !== 'job') throw new Error('Missing job');
      f.statuses.set(1, {
        ...first,
        delivery: {
          stage: 'implementation',
          activity: 'awaiting-answer',
          active: false,
          commit: base,
          ready: false,
          landed: false,
        },
      });
      f.setIssues([
        issue(1),
        { ...issue(2), blockers: [1], blockersReady: false, joinRequired: true },
        issue(3),
      ]);
      await f.run((s) => s.tick(base));
      expect(f.launches).toEqual([1, 3]);
      expect(f.preparations).toEqual([]);
    } finally {
      await f.runtime.dispose();
    }
  }
);
it.each([
  { model: 'unavailable', effort: null, mode: null, permissionLevel: null },
  { model: 'gpt-6.1-sol', effort: 'unsupported', mode: null, permissionLevel: null },
  { model: 'standard-only', effort: null, mode: 'fast' as const, permissionLevel: null },
  { model: 'gpt-6.1-sol', effort: null, mode: null, permissionLevel: 'approval-required' as const },
  { model: 'claude-opus-5-5', effort: null, mode: null, permissionLevel: null },
  {
    provider: 'claudeAgent' as const,
    model: 'gpt-6.1-sol',
    effort: null,
    mode: null,
    permissionLevel: null,
  },
  {
    provider: 'claudeAgent' as const,
    model: 'claude-haiku-5-5',
    effort: null,
    mode: null,
    ultracode: true,
    permissionLevel: null,
  },
  {
    provider: 'claudeAgent' as const,
    model: 'claude-opus-5-5',
    effort: null,
    mode: null,
    permissionLevel: 'auto' as const,
  },
])(
  'rejects unsupported execution settings without saving controls: %j',
  capabilityTests,
  async (execution) => {
    const f = fixture();
    try {
      expect(
        await f.run((s) =>
          s.configure({ revision: -1, concurrency: 2, allowance: 2, paused: false, execution })
        )
      ).toBe('unsupported-execution');
      expect(f.snapshot().revision).toBe(-1);
    } finally {
      await f.runtime.dispose();
    }
  }
);
it('saves Claude execution settings and captures them at admission', capabilityTests, async () => {
  const f = fixture();
  const execution = {
    provider: 'claudeAgent' as const,
    model: 'claude-opus-5-5',
    effort: 'max',
    mode: 'fast' as const,
    ultracode: true,
    permissionLevel: 'full-access' as const,
  };
  try {
    expect(
      await f.run((s) =>
        s.configure({ revision: -1, concurrency: 1, allowance: 1, paused: false, execution })
      )
    ).toBe('saved');
    await f.reopen();
    expect(f.snapshot().execution).toEqual(execution);
    await f.run((s) => s.tick(base));
    expect(f.snapshot().admissions[0]).toMatchObject({ execution });
  } finally {
    await f.runtime.dispose();
  }
});
it('saves Standard mode for a model that does not support Fast', capabilityTests, async () => {
  const f = fixture();
  const execution = {
    model: 'standard-only',
    effort: null,
    mode: 'standard' as const,
    permissionLevel: null,
  };
  try {
    expect(
      await f.run((s) =>
        s.configure({ revision: -1, concurrency: 1, allowance: 1, paused: false, execution })
      )
    ).toBe('saved');
    expect(f.snapshot().execution).toEqual(execution);
  } finally {
    await f.runtime.dispose();
  }
});
it(
  'captures execution settings at admission and preserves them across configuration changes',
  capabilityTests,
  async () => {
    const f = fixture();
    const execution = {
      model: 'gpt-6.2-sol',
      effort: 'high',
      mode: 'fast' as const,
      permissionLevel: 'auto' as const,
    };
    try {
      expect(
        await f.run((s) =>
          s.configure({ revision: -1, concurrency: 1, allowance: 2, paused: false, execution })
        )
      ).toBe('saved');
      await f.reopen();
      await f.run((s) => s.tick(base));
      expect(f.snapshot().admissions[0]).toMatchObject({ execution });
      const revision = f.snapshot().revision;
      expect(
        await f.run((s) =>
          s.configure({
            revision,
            concurrency: 1,
            allowance: 2,
            paused: false,
            execution: { ...execution, model: 'gpt-6.1-sol', mode: 'standard' },
          })
        )
      ).toBe('saved');
      expect(f.snapshot().admissions[0]).toMatchObject({ execution });
      expect(
        await f.run((s) =>
          s.configure({ revision, concurrency: 1, allowance: 2, paused: false, execution })
        )
      ).toBe('conflict');
      expect(f.launches).toEqual([1]);
    } finally {
      await f.runtime.dispose();
    }
  }
);
it(
  'persists pause and reductions without cancelling jobs; rejects stale control edits',
  capabilityTests,
  async () => {
    const f = fixture();
    try {
      expect(
        await f.run((s) =>
          s.configure({ revision: -1, concurrency: -1, allowance: -1, paused: true })
        )
      ).toBe('saved');
      await f.run((s) => s.tick(base));
      expect(f.launches).toEqual([]);
      expect(
        await f.run((s) =>
          s.configure({ revision: -1, concurrency: 3, allowance: 3, paused: false })
        )
      ).toBe('conflict');
      await f.run((s) => s.configure({ revision: 0, concurrency: 3, allowance: 3, paused: false }));
      await f.run((s) => s.tick(base));
      expect(f.launches).toEqual([1, 2, 3]);
      await f.run((s) =>
        s.configure({
          revision: f.snapshot().revision,
          concurrency: 1,
          allowance: 1,
          paused: false,
        })
      );
      await f.run((s) => s.tick(base));
      expect(f.launches).toEqual([1, 2, 3]);
      expect((await f.run((s) => s.status())).jobs).toHaveLength(3);
    } finally {
      await f.runtime.dispose();
    }
  }
);
it.each([0, -2, 1.5, Number.NaN])('rejects invalid limits %s', capabilityTests, async (value) => {
  const f = fixture();
  try {
    expect(
      await f.run((s) =>
        s.configure({ revision: -1, concurrency: value, allowance: 1, paused: false })
      )
    ).toBe('rejected');
  } finally {
    await f.runtime.dispose();
  }
});

it('rejects ignored CI names that exceed the Factory prompt budget', capabilityTests, async () => {
  const f = fixture();
  try {
    expect(
      await f.run((s) =>
        s.configure({
          revision: -1,
          concurrency: 1,
          allowance: 1,
          paused: true,
          ignoredCiChecks: ['α'.repeat(9000)],
        })
      )
    ).toBe('invalid-ci-rules');
    expect((await f.run((s) => s.status())).state.ignoredCiChecks).toBeUndefined();
  } finally {
    await f.runtime.dispose();
  }
});

it(
  'recovers a reservation made before launch and does not charge another admission',
  capabilityTests,
  async () => {
    const f = fixture();
    try {
      await Effect.runPromise(
        f.store.save({
          ...f.snapshot(),
          revision: 0,
          admissions: [{ issue: 1, base, context: 'Retained scope' }],
        })
      );
      await f.run((s) => s.tick(base));
      await f.run((s) => s.tick(base));
      expect(f.launches).toEqual([1]);
      expect(f.snapshot().admissions).toEqual([{ issue: 1, base, context: 'Retained scope' }]);
    } finally {
      await f.runtime.dispose();
    }
  }
);
it(
  'launches from the planning snapshot when external requirements change during planning',
  capabilityTests,
  async () => {
    const f = fixture();
    try {
      f.duringPlan(() => f.setIssues([{ ...issue(1), body: 'Changed authorized scope' }]));
      await f.run((s) => s.tick(base));
      expect(f.launches).toEqual([1]);
      expect(f.snapshot().admissions.map((a) => a.issue)).toEqual([1]);
    } finally {
      await f.runtime.dispose();
    }
  }
);
it(
  'does not admit a proposal when admissions are paused during planning',
  capabilityTests,
  async () => {
    const f = fixture();
    try {
      f.duringPlan(() =>
        Effect.runSync(
          f.store.save({ ...f.snapshot(), revision: f.snapshot().revision + 1, paused: true })
        )
      );
      await f.run((s) => s.tick(base));
      expect(f.launches).toEqual([]);
    } finally {
      await f.runtime.dispose();
    }
  }
);
it.each(['review', 'publication', 'ci'] as const)(
  'counts %s waiting in active capacity',
  capabilityTests,
  async (stage) => {
    const f = fixture();
    try {
      await f.run((s) =>
        s.configure({ revision: -1, concurrency: 1, allowance: -1, paused: false })
      );
      await f.run((s) => s.tick(base));
      const first = f.statuses.get(1);
      if (first?.kind !== 'job') throw new Error('Missing job');
      f.statuses.set(1, {
        ...first,
        delivery: {
          stage,
          activity: 'waiting-for-github',
          commit: base,
          ready: false,
          landed: false,
        },
      });
      await f.run((s) => s.tick(base));
      expect(f.launches).toEqual([1]);
    } finally {
      await f.runtime.dispose();
    }
  }
);

it(
  'allows unlimited concurrency and allowance without charging replayed admissions',
  capabilityTests,
  async () => {
    const f = fixture();
    try {
      await f.run((s) =>
        s.configure({ revision: -1, concurrency: -1, allowance: -1, paused: false })
      );
      await f.run((s) => s.tick(base));
      expect(f.launches).toEqual([1, 2, 3, 4]);
      await f.run((s) => s.tick(base));
      expect(f.snapshot().admissions.map((a) => a.issue)).toEqual([1, 2, 3, 4]);
      expect(await f.run((s) => s.start({ issue: 1, base, context: '' }))).toEqual({
        kind: 'occupied',
      });
    } finally {
      await f.runtime.dispose();
    }
  }
);

it(
  'requires active capacity to resume parked work and does not consume a fresh allowance',
  capabilityTests,
  async () => {
    const f = fixture();
    try {
      await f.run((s) =>
        s.configure({ revision: -1, concurrency: 1, allowance: -1, paused: false })
      );
      await f.run((s) => s.tick(base));
      const first = f.statuses.get(1);
      if (first?.kind !== 'job') throw new Error('Missing first job');
      f.statuses.set(1, {
        ...first,
        delivery: {
          stage: 'implementation',
          active: false,
          activity: 'awaiting-answer',
          commit: base,
          ready: false,
          landed: false,
        },
      });
      await f.run((s) => s.tick(base));
      expect(f.launches).toEqual([1, 2]);
      expect(await f.run((s) => s.resume({ jobId: '1', index: 0, questionId: 'q' }))).toEqual({
        kind: 'occupied',
      });
      expect(f.resumed).toEqual([]);
      await f.run((s) =>
        s.configure({ revision: f.snapshot().revision, concurrency: 2, allowance: 1, paused: true })
      );
      expect(await f.run((s) => s.resume({ jobId: '1', index: 0, questionId: 'q' }))).toMatchObject(
        {
          kind: 'job',
        }
      );
      expect(f.resumed).toEqual([1]);
      expect(f.snapshot().admissions.map((a) => a.issue)).toEqual([1, 2]);
    } finally {
      await f.runtime.dispose();
    }
  }
);

it(
  'rejects invalid or ineligible manual requests without consuming the distinct allowance',
  capabilityTests,
  async () => {
    const f = fixture();
    try {
      expect(await f.run((s) => s.start({ issue: 1, base: 'bad', context: '' }))).toEqual({
        kind: 'rejected',
      });
      f.setIssues([{ ...issue(1), author: 'outside' }]);
      expect(await f.run((s) => s.start({ issue: 1, base, context: '' }))).toEqual({
        kind: 'rejected',
      });
      expect(f.snapshot().admissions).toEqual([]);
      f.setIssues([issue(1)]);
      expect(await f.run((s) => s.start({ issue: 1, base, context: '' }))).toMatchObject({
        kind: 'job',
      });
    } finally {
      await f.runtime.dispose();
    }
  }
);
it('cancels only the identified job while retaining its admission', capabilityTests, async () => {
  const f = fixture();
  try {
    expect(await f.run((s) => s.cancel('missing'))).toEqual({ kind: 'rejected' });
    await f.run((s) => s.configure({ revision: -1, concurrency: 2, allowance: -1, paused: false }));
    await f.run((s) => s.tick(base));
    expect(await f.run((s) => s.cancel('1'))).toMatchObject({
      kind: 'job',
      delivery: { activity: 'cancelled' },
    });
    expect(f.statuses.get(2)).toMatchObject({ kind: 'job', execution: { kind: 'absent' } });
    expect(f.snapshot().admissions.map((a) => a.issue)).toEqual([1, 2]);
  } finally {
    await f.runtime.dispose();
  }
});

it(
  'retains an uncertain resumed slot across recovery until the existing job is reconciled',
  capabilityTests,
  async () => {
    const f = fixture();
    try {
      await f.run((s) => s.start({ issue: 1, base, context: 'Retained scope' }));
      const first = f.statuses.get(1);
      if (first?.kind !== 'job') throw new Error('Missing first job');
      f.statuses.set(1, {
        ...first,
        delivery: {
          stage: 'implementation',
          active: false,
          commit: base,
          ready: false,
          landed: false,
          activity: 'awaiting-answer',
        },
      });
      await Effect.runPromise(
        f.store.save({
          ...f.snapshot(),
          revision: f.snapshot().revision + 1,
          allowance: -1,
          resuming: [{ issue: 1, index: 0, questionId: 'q', run: { id: 'run-1', ordinal: 1 } }],
        })
      );
      await f.run((s) => s.tick(base));
      expect(f.launches).toEqual([1]);
      f.statuses.set(1, {
        ...first,
        execution: {
          kind: 'found',
          threadId: 'thread-1',
          status: 'running',
          worktree: '/worker',
          branch: first.intent.branch,
          model: 'gpt-6.1-sol',
          run: { id: 'run-2', ordinal: 2 },
        },
      });
      expect((await f.run((s) => s.status())).state.resuming).toEqual([]);
      expect(f.resumed).toEqual([]);
      expect(f.snapshot().admissions).toHaveLength(1);
    } finally {
      await f.runtime.dispose();
    }
  }
);

it(
  'does not manually admit a dependent of parked work even with claimed prerequisite readiness',
  capabilityTests,
  async () => {
    const f = fixture();
    try {
      await f.run((s) =>
        s.configure({ revision: -1, concurrency: 1, allowance: -1, paused: false })
      );
      await f.run((s) => s.start({ issue: 1, base, context: '' }));
      const first = f.statuses.get(1);
      if (first?.kind !== 'job') throw new Error('Missing first job');
      f.statuses.set(1, {
        ...first,
        delivery: {
          stage: 'implementation',
          active: false,
          activity: 'awaiting-answer',
          commit: base,
          ready: false,
          landed: false,
        },
      });
      f.setIssues([
        issue(1),
        { ...issue(2), blockers: [1], blockersReady: false, joinRequired: true },
        issue(3),
      ]);
      expect(await f.run((s) => s.start({ issue: 2, base, context: '' }))).toEqual({
        kind: 'rejected',
      });
      expect(f.launches).toEqual([1]);
      expect(await f.run((s) => s.start({ issue: 3, base, context: '' }))).toMatchObject({
        kind: 'job',
      });
      expect(f.launches).toEqual([1, 3]);
      expect(f.preparations).toEqual([]);
    } finally {
      await f.runtime.dispose();
    }
  }
);

it(
  'admits both forks at the verified prerequisite tip and retains their PR target',
  capabilityTests,
  async () => {
    const f = fixture();
    const a = 'b'.repeat(40);
    try {
      await f.run((s) =>
        s.configure({ revision: -1, concurrency: 2, allowance: -1, paused: false })
      );
      f.setIssues([issue(1)]);
      await f.run((s) => s.tick(base));
      const first = f.statuses.get(1);
      if (first?.kind !== 'job') throw new Error('Missing prerequisite');
      f.statuses.set(1, {
        ...first,
        delivery: { stage: 'ci', commit: a, ready: true, landed: false },
      });
      f.setIssues(
        [2, 3].map((number) => ({
          ...issue(number),
          blockers: [1],
          prerequisite: {
            base: a,
            prBase: 'factory/A',
            evidence: 'Issue 1, PR 10, reviewed A with passing CI',
          },
        }))
      );
      f.setAvailableCode([{ issue: 1, pr: 10, commit: a }], 10);
      f.proposeActions(
        [2, 3].map((number) => ({
          ...implementationAction(`fork-${number}`, number),
          base: { kind: 'pr', issue: 1, pr: 10, head: a },
        }))
      );
      await f.run((s) => s.tick(base));
      expect(f.launches).toEqual([1, 2, 3]);
      expect(f.snapshot().admissions.slice(1)).toMatchObject(
        [2, 3].map((number) => ({
          issue: number,
          includeCodeFromIssues: [1],
          selectionBase: base,
          base: a,
          prBase: 'factory/A',
          context: '',
          prerequisiteEvidence: 'Issue 1, PR 10, reviewed A with passing CI',
        }))
      );
    } finally {
      await f.runtime.dispose();
    }
  }
);

it(
  'preserves the full supported maintainer context when binding prerequisite evidence',
  capabilityTests,
  async () => {
    const f = fixture();
    try {
      f.setIssues([
        {
          ...issue(2),
          blockers: [1],
          prerequisite: { base: 'b'.repeat(40), prBase: 'factory/A', evidence: 'Verified A' },
        },
      ]);
      expect(
        await f.run((s) => s.start({ issue: 2, base, context: 'x'.repeat(16000) }))
      ).toMatchObject({ kind: 'job' });
      expect(f.snapshot().admissions[0]).toMatchObject({
        context: 'x'.repeat(16000),
        prerequisiteEvidence: 'Verified A',
        base: 'b'.repeat(40),
        prBase: 'factory/A',
      });
    } finally {
      await f.runtime.dispose();
    }
  }
);

it(
  'rejects a new planner selection and a manual start that require an implicit join',
  capabilityTests,
  async () => {
    const f = fixture();
    try {
      f.setIssues([{ ...issue(5), blockers: [3, 4], blockersReady: false, joinRequired: true }]);
      f.proposeLegacySelection(5);
      await f.run((s) => s.tick(base));
      expect(await f.run((s) => s.start({ issue: 5, base, context: '' }))).toEqual({
        kind: 'rejected',
      });
      expect(f.preparations).toEqual([]);
      expect(f.launches).toEqual([]);
      expect(f.snapshot().admissions).toEqual([]);
    } finally {
      await f.runtime.dispose();
    }
  }
);

it(
  'starts an independent selection while retaining a blocked preparation across restart',
  capabilityTests,
  async () => {
    const f = fixture();
    let plans = 0;
    f.duringPlan(() => plans++);
    f.setIssues([
      { ...issue(5), blockers: [3, 4], blockersReady: false, joinRequired: true },
      issue(6),
    ]);
    try {
      await f.run((s) =>
        s.configure({ revision: -1, concurrency: 2, allowance: 3, paused: false })
      );
      await f.retainSelection({ issue: 5, blockers: [3, 4] }, { issue: 6 });
      await f.run((s) => s.tick(base));
      expect(f.launches).toEqual([6]);
      expect(f.snapshot().admissions.map((a) => a.issue)).toEqual([6]);
      expect(f.snapshot().cycle?.selected?.map((item) => item.issue)).toEqual([5, 6]);
      await f.reopen();
      await f.run((s) => s.tick(base));
      expect(f.launches).toEqual([6]);
      f.prepareSucceeds();
      await f.run((s) => s.tick(base));
      expect(f.launches).toEqual([6, 5]);
      expect(f.snapshot().cycle).toBeUndefined();
      expect(plans).toBe(0);
    } finally {
      await f.runtime.dispose();
    }
  }
);

it(
  'retains a legacy batch when its first admission loses the schedule revision',
  capabilityTests,
  async () => {
    const f = fixture();
    let plans = 0;
    let advanced = false;
    f.duringPlan(() => plans++);
    f.setIssues([issue(5), issue(6)]);
    try {
      await f.run((s) =>
        s.configure({ revision: -1, concurrency: 2, allowance: 3, paused: false })
      );
      await f.retainSelection({ issue: 5 }, { issue: 6 });
      f.beforeSave((next) =>
        Effect.gen(function* () {
          if (advanced || next.admissions[0]?.issue !== 5) return;
          advanced = true;
          const current = f.snapshot();
          expect(
            yield* f.store.save({ ...current, revision: current.revision + 1 }).pipe(Effect.orDie)
          ).toBe(true);
        })
      );

      await f.run((s) => s.tick(base));
      expect(advanced).toBe(true);
      expect(f.launches).toEqual([]);
      expect(f.snapshot().admissions).toEqual([]);
      expect(f.snapshot().cycle).toMatchObject({
        requestId: 'pre-cutover-selection',
        selected: [{ issue: 5 }, { issue: 6 }],
        bases: [{ issue: 5, base }],
      });

      await f.run((s) => s.tick(base));
      expect(f.launches).toEqual([5, 6]);
      expect(f.snapshot().cycle).toBeUndefined();
      expect(plans).toBe(0);
    } finally {
      await f.runtime.dispose();
    }
  }
);

it(
  'retries selected join preparation without asking the advisory planner again for unchanged input',
  capabilityTests,
  async () => {
    const f = fixture();
    let plans = 0;
    f.duringPlan(() => {
      plans++;
    });
    f.setIssues([{ ...issue(5), blockers: [3, 4], blockersReady: false, joinRequired: true }]);
    try {
      await f.retainSelection({ issue: 5, blockers: [3, 4] });
      await f.run((s) => s.tick(base));
      f.prepareSucceeds();
      await f.run((s) => s.tick(base));
      expect(plans).toBe(0);
      expect(f.preparations).toEqual([5, 5]);
      expect(f.launches).toEqual([5]);
    } finally {
      await f.runtime.dispose();
    }
  }
);

it('rejects cyclic join proposals before preparing any branches', capabilityTests, async () => {
  const f = fixture();
  f.setIssues([
    { ...issue(4), blockers: [5], blockersReady: false, joinRequired: true },
    { ...issue(5), blockers: [4], blockersReady: false, joinRequired: true },
  ]);
  try {
    await f.run((s) => s.tick(base));
    expect(f.preparations).toEqual([]);
    expect(f.launches).toEqual([]);
    expect(f.snapshot().admissions).toEqual([]);
  } finally {
    await f.runtime.dispose();
  }
});

it(
  'reconciles an existing join while its prerequisite CI wait occupies the last slot',
  capabilityTests,
  async () => {
    const f = fixture();
    try {
      f.setIssues([issue(3)]);
      await f.run((s) =>
        s.configure({ revision: -1, concurrency: 1, allowance: -1, paused: false })
      );
      await f.run((s) => s.tick(base));
      const c = f.statuses.get(3);
      if (c?.kind !== 'job') throw new Error('Missing C job');
      const ready = {
        ...c,
        delivery: { stage: 'ci' as const, commit: base, ready: true, landed: false },
      };
      f.statuses.set(3, ready);
      f.setIssues([{ ...issue(5), blockers: [3, 4], blockersReady: false, joinRequired: true }]);
      await f.retainSelection({ issue: 5, blockers: [3, 4] });
      await f.run((s) => s.tick(base));
      expect(f.launches).toEqual([3]);
      f.statuses.set(3, { ...ready, delivery: { ...ready.delivery, ready: false } });
      f.onReconcile(() => {
        f.statuses.set(3, ready);
        f.prepareSucceeds();
      });
      await f.run((s) => s.tick(base));
      expect(f.launches).toEqual([3, 5]);
      expect(f.snapshot().admissions.map((item) => item.issue)).toEqual([3, 5]);
    } finally {
      await f.runtime.dispose();
    }
  }
);

it(
  'counts conflict recovery against concurrency and releases parked or verified recovery without another admission',
  capabilityTests,
  async () => {
    const f = fixture();
    try {
      const scheduler = await f.runtime.runPromise(Scheduler);
      f.setRecoveries([
        {
          issue: 4,
          pr: 'https://github.com/rafaeltab/wallpaperdb/pull/104',
          progress: 'Awaiting CI',
          active: true,
        },
      ]);
      expect(await f.runtime.runPromise(scheduler.start({ issue: 1, base, context: '' }))).toEqual({
        kind: 'occupied',
      });
      await f.runtime.runPromise(scheduler.tick(base));
      expect(f.launches).toEqual([]);
      f.setRecoveries([
        {
          issue: 4,
          pr: 'https://github.com/rafaeltab/wallpaperdb/pull/104',
          progress: 'Question in T3',
          active: false,
        },
      ]);
      await f.runtime.runPromise(scheduler.start({ issue: 1, base, context: '' }));
      expect(f.launches).toEqual([1]);
      expect(
        (await f.runtime.runPromise(scheduler.status())).state.admissions.map((a) => a.issue)
      ).toEqual([1]);
    } finally {
      await f.runtime.dispose();
    }
  }
);

it.each([-1, 1, 2])(
  'does not recursively observe an admitted repair while deciding recovery capacity, concurrency=%s',
  capabilityTests,
  async (concurrency) => {
    const store = controlledScheduleStore();
    const admitted = { issue: 2, base, context: 'Retained repair' };
    const busy: Status = {
      kind: 'job',
      intent: {
        ...admitted,
        id: 'B',
        branch: 'B',
        issueUrl: issue(2).url,
        createdAt: 0,
        expectedStage: 'implementation',
      },
      execution: { kind: 'absent' },
      elapsedMs: 0,
    };
    let admission: import('../src/capabilities/job/index.js').RecoveryAdmission | undefined;
    let depth = 0;
    let maximumDepth = 0;
    const decisions: boolean[] = [];
    const job: Job = {
      retry: () => Effect.die('Unexpected fresh retry in this fixture'),
      readPublication: () => Effect.succeed(undefined),
      status: () =>
        Effect.gen(function* () {
          depth++;
          maximumDepth = Math.max(maximumDepth, depth);
          // Bound the adverse recursion rather than waiting for the test deadline.
          expect(depth).toBeLessThan(3);
          if (admission) yield* admission(4);
          depth--;
          return busy;
        }),
      start: () => Effect.die('Existing admission must not launch again'),
      resume: () => Effect.succeed({ kind: 'rejected' as const }),
      cancel: () => Effect.succeed({ kind: 'rejected' as const }),
    };
    const runtime = ManagedRuntime.make(
      SchedulerLive.pipe(
        Layer.provide(controlledPlanningSafetyLayer),
        Layer.provide(Layer.succeed(Time, { now: () => Effect.succeed(0) })),
        Layer.provide(
          Layer.mergeAll(
            Layer.succeed(ScheduleStore, store),
            Layer.succeed(JobPool, { job: () => Effect.succeed(job) }),
            Layer.succeed(Issues, {
              inspect: () => Effect.die('Recovery must not discover new issues'),
              pullRequest: () => Effect.succeed({ kind: 'absent' as const }),
              recoveries: () => Effect.succeed([]),
              reconcile: (authorize) =>
                Effect.gen(function* () {
                  if (!authorize) throw new Error('Missing recovery authorization');
                  admission = authorize;
                  decisions.push(yield* authorize(4));
                  admission = undefined;
                }),
            }),
            Layer.succeed(Plan, {
              verification: () => Effect.succeed(null),
              preview: () => Effect.die('Paused admissions must not plan'),
            }),
            Layer.succeed(PlanningSource, {
              verify: () => Effect.succeed(undefined),
              read: () => Effect.die('Paused admissions must not discover'),
            })
          )
        )
      )
    );
    try {
      await Effect.runPromise(
        store.save({ revision: 0, concurrency, allowance: 1, paused: true, admissions: [admitted] })
      );
      const scheduler = await runtime.runPromise(Scheduler);
      await runtime.runPromise(scheduler.tick(base));
      await runtime.runPromise(scheduler.tick(base));
      expect(maximumDepth).toBe(1);
      expect(decisions).toEqual([concurrency !== 1, concurrency !== 1]);
      expect((await runtime.runPromise(scheduler.status())).state.admissions).toEqual([admitted]);
    } finally {
      await runtime.dispose();
    }
  }
);

it(
  'publishes completed recovery facts before failing planner discovery without admitting work',
  capabilityTests,
  async () => {
    const f = fixture();
    try {
      f.setRecoveries([
        {
          issue: 4,
          pr: 'https://github.com/rafaeltab/wallpaperdb/pull/104',
          progress: 'Awaiting answer',
          active: false,
          question: 'Approved scope?',
          threadId: 'restacker',
        },
      ]);
      f.failDiscovery();
      await expect(f.run((scheduler) => scheduler.tick(base))).rejects.toMatchObject({
        _tag: 'Unavailable',
        operation: 'controlled-discovery',
      });
      expect(f.published.at(-1)).toMatchObject({
        recoveries: [{ issue: 4, question: 'Approved scope?', active: false }],
      });
      expect(f.launches).toEqual([]);
      expect(f.snapshot().admissions).toEqual([]);
    } finally {
      await f.runtime.dispose();
    }
  }
);

it(
  'does not admit work when completed observation publication fails',
  capabilityTests,
  async () => {
    const f = fixture();
    try {
      f.failPublication();
      await expect(f.run((scheduler) => scheduler.tick(base))).rejects.toMatchObject({
        _tag: 'Unavailable',
        operation: 'controlled-publication',
      });
      expect(f.launches).toEqual([]);
      expect(f.snapshot().admissions).toEqual([]);
    } finally {
      await f.runtime.dispose();
    }
  }
);

it('does not pass the preflight discovery clock as a model deadline', capabilityTests, async () => {
  const { vi } = await import('vitest');
  let now = 1000;
  const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
  const f = fixture({
    read: () => {
      now += 30000;
    },
    propose: (deadline) => {
      expect(deadline).toBeUndefined();
    },
  });
  try {
    const scheduler = await f.runtime.runPromise(Scheduler);
    await f.runtime.runPromise(
      scheduler.configure({ revision: 0, concurrency: 1, allowance: 1, paused: false })
    );
    await f.runtime.runPromise(scheduler.tick(base));
  } finally {
    clock.mockRestore();
    await f.runtime.dispose();
  }
});

it('collects once to plan and launch a complete batch', capabilityTests, async () => {
  let reads = 0;
  const f = fixture({
    read: () => {
      reads++;
    },
    propose: () => {
      expect(reads).toBe(1);
    },
  });
  try {
    await f.run((s) => s.configure({ revision: -1, concurrency: 3, allowance: 3, paused: false }));
    await f.run((s) => s.tick(base));
    expect(f.launches).toEqual([1, 2, 3]);
    expect(reads).toBe(1);
  } finally {
    await f.runtime.dispose();
  }
});

it(
  'retains the accepted batch through restart and preparation without another collection or planner call',
  capabilityTests,
  async () => {
    let plans = 0;
    const f = fixture({
      read: () => {},
      propose: () => {
        plans++;
      },
    });
    f.setIssues([{ ...issue(5), blockersReady: false, joinRequired: true }]);
    try {
      await f.retainSelection({ issue: 5 });
      await f.run((s) => s.tick(base));
      expect(f.snapshot().cycle?.selected?.map((s) => s.issue)).toEqual([5]);
      f.failDiscovery();
      await f.reopen();
      f.prepareSucceeds();
      await f.run((s) => s.tick(base));
      expect(plans).toBe(0);
      expect(f.launches).toEqual([5]);
      expect(f.snapshot().cycle).toBeUndefined();
    } finally {
      await f.runtime.dispose();
    }
  }
);

it(
  'does not let a concurrent cycle or manual start consume a batch slot during planning',
  capabilityTests,
  async () => {
    const entered = await Effect.runPromise(Deferred.make<void>());
    const release = await Effect.runPromise(Deferred.make<void>());
    let plans = 0;
    const f = fixture({
      read: () => {},
      propose: () => {
        plans++;
      },
    });
    f.gatePlan(
      Effect.gen(function* () {
        yield* Deferred.succeed(entered, undefined);
        yield* Deferred.await(release);
      })
    );
    try {
      await f.run((s) =>
        s.configure({ revision: -1, concurrency: 2, allowance: 2, paused: false })
      );
      const first = f.run((s) => s.tick(base));
      await Effect.runPromise(Deferred.await(entered));
      const competing = f.run((s) => s.tick(base));
      const manual = f.run((s) => s.start({ issue: 3, base, context: '' }));
      expect(plans).toBe(1);
      expect(f.launches).toEqual([]);
      await Effect.runPromise(Deferred.succeed(release, undefined));
      await Promise.all([first, competing]);
      expect(await manual).toMatchObject({ kind: 'occupied' });
      expect(f.launches).toEqual([1, 2]);
      expect(plans).toBe(1);
    } finally {
      await Effect.runPromise(Deferred.succeed(release, undefined));
      await f.runtime.dispose();
    }
  }
);
it(
  'retries local selection persistence across restart without buying another model plan',
  capabilityTests,
  async () => {
    let plans = 0;
    const f = fixture({
      read: () => {},
      propose: () => {
        plans++;
      },
    });
    try {
      f.failSelectedPersistence(true);
      await expect(f.run((s) => s.tick(base))).rejects.toMatchObject({
        operation: 'controlled-selection-persistence',
      });
      expect(f.launches).toEqual([]);
      await f.reopen();
      f.failSelectedPersistence(false);
      await f.run((s) => s.tick(base));
      expect(plans).toBe(1);
      expect(f.launches).toEqual([1]);
    } finally {
      await f.runtime.dispose();
    }
  }
);

it(
  'keeps the proposed actions pending when their acceptance loses the schedule revision',
  capabilityTests,
  async () => {
    const f = fixture();
    let plans = 0;
    let advanced = false;
    f.duringPlan(() => plans++);
    try {
      f.beforeSave((next) =>
        Effect.gen(function* () {
          if (advanced || next.cycle?.selected === undefined || !next.actions?.length) return;
          advanced = true;
          const current = f.snapshot();
          expect(
            yield* f.store.save({ ...current, revision: current.revision + 1 }).pipe(Effect.orDie)
          ).toBe(true);
        })
      );

      await f.run((s) => s.tick(base));
      const requestId = f.snapshot().cycle?.requestId;
      expect(advanced).toBe(true);
      expect(requestId).toBeDefined();
      expect(f.snapshot().cycle?.selected).toBeUndefined();
      expect(f.snapshot().actions).toBeUndefined();
      expect(f.launches).toEqual([]);

      await f.run((s) => s.tick(base));
      expect(f.launches).toEqual([1]);
      expect(f.snapshot().actions?.map(({ action }) => action.id)).toEqual([`work-1-${requestId}`]);
      expect(f.snapshot().cycle).toBeUndefined();
      expect(plans).toBe(1);
    } finally {
      await f.runtime.dispose();
    }
  }
);

it(
  'uses the owned preparation reservation at concurrency one and automatically launches its selection',
  capabilityTests,
  async () => {
    const f = fixture();
    f.setIssues([{ ...issue(5), blockersReady: false, joinRequired: true }]);
    f.prepareSucceeds();
    try {
      await f.retainSelection({ issue: 5 });
      await f.run((s) => s.tick(base));
      expect(f.preparationDecisions).toEqual([true]);
      expect(f.launches).toEqual([5]);
      expect(f.snapshot().admissions).toHaveLength(1);
    } finally {
      await f.runtime.dispose();
    }
  }
);

it(
  'keeps recovery authorization reserved until an active owning journal is observed',
  capabilityTests,
  async () => {
    const f = fixture();
    try {
      f.setRecoveries([
        {
          issue: 42,
          pr: 'https://github.com/rafaeltab/wallpaperdb/pull/42',
          active: false,
          progress: 'Waiting for capacity',
        },
      ]);
      expect(await f.run((s) => s.authorizeRecovery(42))).toBe(true);
      await f.run((s) => s.tick(base));
      expect(f.launches).toEqual([]);
      expect(f.snapshot().recovering).toEqual([42]);
      f.setRecoveries([
        {
          issue: 42,
          pr: 'https://github.com/rafaeltab/wallpaperdb/pull/42',
          active: true,
          progress: 'Running',
        },
      ]);
      await f.run((s) => s.status());
      expect(f.snapshot().recovering).toEqual([]);
      await f.run((s) => s.tick(base));
      expect(f.launches).toEqual([]);
      f.setRecoveries([
        {
          issue: 42,
          pr: 'https://github.com/rafaeltab/wallpaperdb/pull/42',
          active: false,
          progress: 'Complete',
        },
      ]);
      await f.run((s) => s.tick(base));
      expect(f.launches).toEqual([1]);
    } finally {
      await f.runtime.dispose();
    }
  }
);

it(
  'retains a planned selection when its external title changes during preparation',
  capabilityTests,
  async () => {
    let plans = 0;
    const f = fixture({
      read: () => {},
      propose: () => {
        plans++;
      },
    });
    f.setIssues([{ ...issue(5), blockersReady: false, joinRequired: true }]);
    try {
      await f.retainSelection({ issue: 5 });
      await f.run((s) => s.tick(base));
      f.setIssues([
        { ...issue(5), title: 'Changed authorized task', blockersReady: false, joinRequired: true },
      ]);
      f.prepareSucceeds();
      await f.run((s) => s.tick(base));
      expect(plans).toBe(0);
      expect(f.launches).toEqual([5]);
    } finally {
      await f.runtime.dispose();
    }
  }
);

it.each([false, true])(
  'retains prepared work without recollecting join comments or scope edits=%s',
  capabilityTests,
  async (scopeEdit) => {
    let plans = 0;
    const f = fixture({
      read: () => {},
      propose: () => {
        plans++;
      },
    });
    const selected = { ...issue(5), blockers: [3], blockersReady: false, joinRequired: true };
    const included = { ...issue(3), open: false };
    f.setIssues([selected, included]);
    try {
      await f.run((s) => s.configure({ revision: 0, concurrency: 1, allowance: 1, paused: false }));
      await f.retainSelection({ issue: 5, blockers: [3] });
      await f.run((s) => s.tick(base));
      const evidence = `Verified issue-only join: https://github.com/rafaeltab/wallpaperdb/pull/103 at ${'b'.repeat(40)}, tree ${'c'.repeat(40)}, parent ${'d'.repeat(40)}. CI passed on this replayed tree. Original independent review commit ${'e'.repeat(40)}; prior published head ${'f'.repeat(40)}. Automatic replays retain original review; conflict recovery records classification and applicable review separately in durable operation state.`;
      f.setIssues([
        selected,
        {
          ...included,
          comments: [
            {
              author: 'rafaeltab',
              body: evidence + (scopeEdit ? '\nAlso change the authorized behavior.' : ''),
            },
          ],
        },
      ]);
      f.prepareSucceeds();
      await f.run((s) => s.tick(base));
      expect(f.launches).toEqual([5]);
      expect(plans).toBe(0);
    } finally {
      await f.runtime.dispose();
    }
  }
);

it(
  'keeps an interrupted cycle exclusive while its model result awaits local persistence',
  capabilityTests,
  async () => {
    let plans = 0;
    const f = fixture({
      read: () => {},
      propose: () => {
        plans++;
      },
    });
    try {
      f.failSelectedPersistence(true);
      await expect(f.run((s) => s.tick(base))).rejects.toMatchObject({
        operation: 'controlled-selection-persistence',
      });
      expect(await f.run((s) => s.start({ issue: 3, base, context: '' }))).toMatchObject({
        kind: 'occupied',
      });
      expect(await f.run((s) => s.authorizeRecovery(42))).toBe(false);
      expect(f.launches).toEqual([]);
      f.failSelectedPersistence(false);
      await f.run((s) => s.tick(base));
      expect(plans).toBe(1);
      expect(f.launches).toEqual([1]);
    } finally {
      await f.runtime.dispose();
    }
  }
);

it(
  'refunds a one-admission allowance once and retains abandoned attempt evidence across reopen',
  capabilityTests,
  async () => {
    const f = fixture();
    try {
      await f.run((s) => s.tick(base));
      const first = f.statuses.get(1);
      if (first?.kind !== 'job') throw new Error('Missing first admission');
      f.statuses.set(1, {
        ...first,
        delivery: {
          stage: 'implementation',
          commit: base,
          ready: false,
          landed: false,
          active: false,
          activity: 'dependency-handback',
          handbackRevision: 0,
        },
      });
      const released = await f.run((s) => s.status());
      expect(released.state.admissions).toEqual([]);
      expect(released.state.released).toMatchObject([
        { jobId: first.intent.id, admission: { issue: 1 } },
      ]);
      await f.reopen();
      await f.run((s) => s.status());
      expect(f.snapshot().released).toHaveLength(1);
      // Another ready issue can consume the restored allowance, without admitting prerequisites.
      f.setIssues([issue(2)]);
      await f.run((s) => s.tick(base));
      expect(f.launches).toEqual([1, 2]);
      expect(f.snapshot().admissions.map((item) => item.issue)).toEqual([2]);
    } finally {
      await f.runtime.dispose();
    }
  }
);

it(
  'blocks ordinary pickup on the discovered prerequisite then admits a fresh generation with retained scope',
  capabilityTests,
  async () => {
    const f = fixture();
    try {
      await f.run((s) => s.start({ issue: 1, base, context: 'Only agreed scope' }));
      const first = f.statuses.get(1);
      if (first?.kind !== 'job') throw new Error('Missing job');
      f.statuses.set(1, {
        ...first,
        delivery: {
          stage: 'implementation',
          commit: base,
          ready: false,
          landed: false,
          active: false,
          activity: 'dependency-handback',
          handbackRevision: 0,
        },
      });
      await f.run((s) => s.status());
      f.setIssues([{ ...issue(1), blockers: [9], blockersReady: false }]);
      await f.run((s) => s.tick(base));
      expect(f.launches).toEqual([1]);
      f.setIssues([issue(1)]);
      await f.run((s) => s.tick(base));
      expect(f.launches).toEqual([1, 1]);
      expect(f.statuses.get(1)).toMatchObject({
        intent: { id: '1:1', generation: 1, context: 'Only agreed scope' },
      });
      expect(f.snapshot().released).toHaveLength(1);
    } finally {
      await f.runtime.dispose();
    }
  }
);

it(
  'starts the next generation with the latest saved context even when it is empty',
  capabilityTests,
  async () => {
    const f = fixture();
    try {
      expect(
        await f.runtime.runPromise(
          f.store.save({
            ...f.snapshot(),
            revision: 0,
            released: [
              { jobId: '1', admission: { issue: 1, base, context: 'Earlier scope' } },
              { jobId: '1:1', admission: { issue: 1, base, generation: 1, context: '' } },
              { jobId: '2', admission: { issue: 2, base, context: 'Unrelated scope' } },
            ],
          })
        )
      ).toBe(true);
      await f.reopen();

      expect(
        await f.run((s) => s.start({ issue: 1, base, context: 'New request scope' }))
      ).toMatchObject({ kind: 'job', intent: { id: '1:2', generation: 2, context: '' } });
      expect(f.snapshot().admissions).toMatchObject([{ issue: 1, generation: 2, context: '' }]);
    } finally {
      await f.runtime.dispose();
    }
  }
);

it(
  'retains admission and allowance when cancellation wins before handback release commits',
  capabilityTests,
  async () => {
    const f = fixture();
    try {
      await f.run((s) => s.tick(base));
      const first = f.statuses.get(1);
      if (first?.kind !== 'job') throw new Error('Missing job');
      f.statuses.set(1, {
        ...first,
        delivery: {
          stage: 'implementation',
          commit: base,
          ready: false,
          landed: false,
          active: false,
          activity: 'dependency-handback',
          handbackRevision: 0,
        },
      });
      f.beforeRelease(() =>
        Effect.sync(() => {
          f.statuses.set(1, {
            ...first,
            controlRevision: 1,
            delivery: {
              stage: 'implementation',
              commit: base,
              ready: false,
              landed: false,
              active: false,
              activity: 'cancelled',
            },
          });
        })
      );
      const result = await f.run((s) => s.status());
      expect(result.state.admissions.map((item) => item.issue)).toEqual([1]);
      expect(result.state.released ?? []).toEqual([]);
      expect(result.jobs[0]).toMatchObject({ delivery: { activity: 'cancelled' } });
    } finally {
      await f.runtime.dispose();
    }
  }
);

it(
  'uses the verification revision rather than newer informational control when guarding release',
  capabilityTests,
  async () => {
    const f = fixture();
    try {
      await f.run((s) => s.tick(base));
      const first = f.statuses.get(1);
      if (first?.kind !== 'job') throw new Error('Missing job');
      f.statuses.set(1, {
        ...first,
        controlRevision: 1,
        delivery: {
          stage: 'implementation',
          commit: base,
          ready: false,
          landed: false,
          active: false,
          activity: 'dependency-handback',
          handbackRevision: 0,
        },
      });
      f.beforeRelease(() =>
        Effect.sync(() => {
          f.statuses.set(1, {
            ...first,
            controlRevision: 1,
            delivery: {
              stage: 'implementation',
              commit: base,
              ready: false,
              landed: false,
              active: true,
              activity: 'continuation-pending',
            },
          });
        })
      );
      const result = await f.run((s) => s.status());
      expect(result.state.admissions.map((item) => item.issue)).toEqual([1]);
      expect(result.state.released ?? []).toEqual([]);
      expect(result.jobs[0]).toMatchObject({
        delivery: { activity: 'continuation-pending', active: true },
      });
    } finally {
      await f.runtime.dispose();
    }
  }
);

it(
  'reports automatic initial acquisition before planning and distinguishes empty discovery from failures',
  capabilityTests,
  async () => {
    const f = fixture();
    try {
      const discovery = await f.runtime.runPromise(PlanningDiscovery);
      f.setIssues([]);
      await f.run((s) =>
        s.configure({
          paused: false,
          concurrency: 1,
          allowance: 3,
          revision: f.snapshot().revision,
        })
      );
      await f.run((s) => s.tick(base));
      expect(await f.runtime.runPromise(discovery.snapshot())).toMatchObject({
        current: [],
        outcome: 'no-ready-matches',
        completedAt: 1234,
      });
      f.failDiscovery();
      await expect(f.run((s) => s.tick(base))).rejects.toBeDefined();
      expect(await f.runtime.runPromise(discovery.snapshot())).toMatchObject({
        current: [],
        outcome: 'unknown',
        failedAt: 1234,
      });
    } finally {
      await f.runtime.dispose();
    }
  }
);

it(
  'exposes automatic gathering during acquisition and ends it at model handoff',
  capabilityTests,
  async () => {
    const observed: number[] = [];
    const f = fixture({
      read: () =>
        observed.push(
          f.runtime.runSync(Effect.flatMap(PlanningDiscovery, (d) => d.snapshot())).current.length
        ),
      propose: () =>
        expect(
          f.runtime.runSync(Effect.flatMap(PlanningDiscovery, (d) => d.snapshot())).current
        ).toEqual([]),
    });
    try {
      await f.run((s) =>
        s.configure({ paused: false, concurrency: 1, allowance: 1, revision: -1 })
      );
      await f.run((s) => s.tick(base));
      expect(observed).toEqual([1]);
    } finally {
      await f.runtime.dispose();
    }
  }
);

const implementationAction = (
  id: string,
  issue: number,
  dependsOn: readonly string[] = []
): ImplementationAction => ({
  id,
  issue,
  kind: 'implement',
  reason: 'Independent implementation',
  base: { kind: 'main' },
  dependsOn,
});

it.each([
  {
    name: 'unknown reference',
    additions: [implementationAction('a', 1, ['missing'])],
    reason: 'Unknown action dependency',
  },
  {
    name: 'duplicate unknown dependency',
    additions: [implementationAction('a', 1, ['missing', 'missing'])],
    reason: 'Duplicate action dependency',
  },
  {
    name: 'cycle',
    additions: [implementationAction('a', 1, ['b']), implementationAction('b', 2, ['a'])],
    reason: 'Cyclic action dependencies',
  },
  {
    name: 'direct dependency',
    additions: [implementationAction('a', 1), implementationAction('b', 2, ['a'])],
    reason: 'Direct implementation dependencies are forbidden',
  },
])(
  'rejects explicit proposals with $name without dispatch',
  capabilityTests,
  async ({ additions, reason }) => {
    const factory = fixture();
    factory.proposeActions(additions);
    try {
      await factory.run((scheduler) =>
        scheduler.configure({
          revision: -1,
          concurrency: 2,
          allowance: 3,
          paused: false,
        })
      );
      const preview = await factory.runtime.runPromise(
        Effect.flatMap(Plan, (plan) => plan.preview())
      );
      expect(preview.rejected).toContainEqual({ issue: 0, reason });
      expect(factory.snapshot().actions).toBeUndefined();
      await factory.run((scheduler) => scheduler.tick(base));
      expect(factory.launches).toEqual([]);
    } finally {
      await factory.runtime.dispose();
    }
  }
);

it(
  'recovers parallel explicit implementations and retains publication before CI passes',
  capabilityTests,
  async () => {
    const factory = fixture();
    const secondStarted = Effect.runSync(Deferred.make<void>());
    factory.gateLaunch((issue) =>
      issue === 1
        ? Deferred.await(secondStarted).pipe(
            Effect.andThen(
              Effect.fail(new Unavailable({ operation: 'uncertain-launch', cause: null }))
            )
          )
        : Deferred.succeed(secondStarted, undefined).pipe(Effect.asVoid)
    );
    factory.proposeActions([implementationAction('first', 1), implementationAction('second', 2)]);
    try {
      await factory.run((scheduler) =>
        scheduler.configure({
          revision: -1,
          concurrency: 3,
          allowance: 3,
          paused: false,
        })
      );
      const preview = await factory.runtime.runPromise(
        Effect.flatMap(Plan, (plan) => plan.preview())
      );
      expect(preview.additions?.map(({ id }) => id)).toEqual(['first', 'second']);
      expect(factory.launches).toEqual([]);
      await factory.run((scheduler) => scheduler.tick(base));
      expect([...factory.launches].sort((a, b) => a - b)).toEqual([1, 2]);
      const first = factory.statuses.get(1);
      if (first?.kind !== 'job') throw new Error('Missing owning job');
      factory.statuses.set(1, {
        ...first,
        publication: {
          pr: 42,
          url: 'https://github.com/rafaeltab/wallpaperdb/pull/42',
          commit: base,
        },
      });
      let seen: readonly string[] | undefined;
      factory.observePlan((input) => {
        seen = input.actionPlan?.map(({ action }) => action.id);
      });
      factory.proposeActions([implementationAction('third', 3, ['first'])]);
      await factory.reopen();
      factory.gateStatus((issue) =>
        Effect.sync(() => {
          if (issue === 1)
            expect(factory.snapshot().actions?.[0]).toMatchObject({
              state: 'published',
              result: { pr: 42, head: base },
            });
        })
      );
      const snapshot = await factory.run((scheduler) => scheduler.tick(base));
      expect(seen).toEqual(['first', 'second']);
      expect([...factory.launches].sort((a, b) => a - b)).toEqual([1, 2]);
      expect(snapshot.state).toMatchObject({
        actions: [
          { action: { id: 'first' }, state: 'published', result: { pr: 42, head: base } },
          { action: { id: 'second' }, state: 'running' },
        ],
      });
      const second = factory.statuses.get(2);
      if (second?.kind !== 'job') throw new Error('Missing owning job');
      await factory.run((scheduler) => scheduler.cancel(second.intent.id));
      const failed = await factory.run((scheduler) => scheduler.tick(base));
      expect(failed.state.actions).toMatchObject([
        { action: { id: 'first' }, state: 'published', result: { pr: 42, head: base } },
        { action: { id: 'second' }, state: 'failed' },
      ]);
    } finally {
      await factory.runtime.dispose();
    }
  }
);

it.each([42, 43])(
  'starts on the exact eligible PR, observed pull request %s',
  capabilityTests,
  async (observedPr) => {
    const factory = fixture();
    const head = 'c'.repeat(40);
    factory.setIssues([
      {
        ...issue(1),
        blockers: [3, 4],
        prerequisite: { base: head, prBase: 'factory/issue-4', evidence: 'Verified CI' },
      },
      issue(3),
      issue(4),
    ]);
    factory.setAvailableCode(
      [
        { issue: 4, pr: 42, commit: head },
        { issue: 3, pr: 41, commit: base },
      ],
      observedPr
    );
    factory.proposeActions([
      {
        ...implementationAction('first', 1),
        base: { kind: 'pr', issue: 4, pr: 42, head, includes: [3] },
      },
    ]);
    try {
      const snapshot = await factory.run((scheduler) => scheduler.tick(base));
      if (observedPr === 42) {
        expect(snapshot.jobs).toMatchObject([
          {
            intent: {
              base: head,
              prBase: 'factory/issue-4',
              basePullRequest: 42,
              includeCodeFromIssues: [4, 3],
            },
          },
        ]);
        expect(factory.launches).toEqual([1]);
      } else {
        expect(snapshot.state.actions).toMatchObject([
          { action: { id: 'first' }, state: 'failed' },
        ]);
        expect(factory.launches).toEqual([]);
      }
      expect(factory.preparations).toEqual([]);
    } finally {
      await factory.runtime.dispose();
    }
  }
);

it(
  'dispatches an independent action while another action is still resolving its base',
  capabilityTests,
  async () => {
    const factory = fixture();
    const secondStarted = Effect.runSync(Deferred.make<void>());
    factory.gateInspection((issue) => (issue === 1 ? Deferred.await(secondStarted) : Effect.void));
    factory.gateLaunch((issue) =>
      issue === 2 ? Deferred.succeed(secondStarted, undefined).pipe(Effect.asVoid) : Effect.void
    );
    factory.proposeActions([implementationAction('first', 1), implementationAction('second', 2)]);
    try {
      await factory.run((scheduler) =>
        scheduler.configure({
          revision: -1,
          concurrency: 2,
          allowance: 2,
          paused: false,
        })
      );
      await factory.run((scheduler) =>
        scheduler.tick(base).pipe(Effect.timeout('2 seconds'), Effect.orDie)
      );
      expect(factory.launches).toEqual([2, 1]);
    } finally {
      await factory.runtime.dispose();
    }
  }
);

it.each([
  { name: 'CI pending', head: 'c'.repeat(40), outcome: { state: 'queued' } },
  {
    name: 'head superseded',
    head: 'd'.repeat(40),
    outcome: { state: 'failed', reason: 'Proposed PR base was superseded' },
  },
  {
    name: 'legacy join required despite the changed head',
    head: 'd'.repeat(40),
    joinRequired: true,
    outcome: { state: 'failed', reason: 'Proposed base requires a legacy join' },
  },
])(
  'classifies a PR base after readiness changes during planning, $name',
  capabilityTests,
  async ({ head, joinRequired, outcome }) => {
    const factory = fixture();
    const pinned = 'c'.repeat(40);
    factory.setIssues([issue(1), issue(4)]);
    factory.setAvailableCode([{ issue: 4, pr: 42, commit: pinned }], 42);
    factory.setObservedBase({ open: true, head });
    factory.proposeActions([
      { ...implementationAction('first', 1), base: { kind: 'pr', issue: 4, pr: 42, head: pinned } },
    ]);
    // The base was available to the planner. Simulate losing verified readiness before dispatch.
    factory.duringPlan(() =>
      factory.setIssues([{ ...issue(1), blockersReady: false, joinRequired }, issue(4)])
    );
    try {
      const snapshot = await factory.run((scheduler) => scheduler.tick(base));
      expect(snapshot.state.actions).toMatchObject([{ action: { id: 'first' }, ...outcome }]);
      if (joinRequired) {
        expect(factory.observedBasePullRequests).toEqual([]);
      } else {
        expect(factory.observedBasePullRequests).toContain(42);
      }
      expect(factory.launches).toEqual([]);
      expect(factory.preparations).toEqual([]);
    } finally {
      await factory.runtime.dispose();
    }
  }
);

it(
  'advances accepted independent work while another admitted job observation is stalled',
  capabilityTests,
  async () => {
    const factory = fixture();
    factory.proposeActions([implementationAction('first', 1), implementationAction('second', 2)]);
    factory.duringPlan(() => factory.setIssues([issue(1), { ...issue(2), blockersReady: false }]));
    try {
      await factory.run((scheduler) =>
        scheduler.configure({
          revision: -1,
          concurrency: 2,
          allowance: 2,
          paused: false,
        })
      );
      const first = await factory.run((scheduler) => scheduler.tick(base));
      expect(first.state.actions).toMatchObject([
        { action: { id: 'first' }, state: 'running' },
        { action: { id: 'second' }, state: 'queued' },
      ]);
      const secondStarted = Effect.runSync(Deferred.make<void>());
      factory.setIssues([issue(1), issue(2)]);
      factory.gateStatus((issue) => (issue === 1 ? Deferred.await(secondStarted) : Effect.void));
      factory.gateLaunch((issue) =>
        issue === 2 ? Deferred.succeed(secondStarted, undefined).pipe(Effect.asVoid) : Effect.void
      );
      await factory.run((scheduler) =>
        scheduler.tick(base).pipe(Effect.timeout('2 seconds'), Effect.orDie)
      );
      expect(factory.launches).toEqual([1, 2]);
    } finally {
      await factory.runtime.dispose();
    }
  }
);

it('rejects action ownership fields on manual starts', capabilityTests, async () => {
  const factory = fixture();
  try {
    expect(
      await factory.run((scheduler) =>
        scheduler.start({ actionId: 'unaccepted', issue: 1, base, context: '' })
      )
    ).toEqual({ kind: 'rejected' });
    expect(factory.snapshot().admissions).toEqual([]);
    expect(factory.launches).toEqual([]);
  } finally {
    await factory.runtime.dispose();
  }
});

it.each(['retired slot', 'eligible managed PR'] as const)(
  'uses responsive admission facts despite an unrelated stalled observation, %s',
  capabilityTests,
  async (kind) => {
    const factory = fixture();
    const onPr = kind === 'eligible managed PR';
    const head = 'c'.repeat(40);
    factory.proposeActions([
      implementationAction('stalled', 1),
      implementationAction('responsive', 3),
    ]);
    try {
      await factory.run((scheduler) =>
        scheduler.configure({
          revision: -1,
          concurrency: 3,
          allowance: 3,
          paused: false,
        })
      );
      await factory.run((scheduler) => scheduler.tick(base));
      const responsive = factory.statuses.get(3);
      if (responsive?.kind !== 'job') throw new Error('Missing responsive job');
      factory.statuses.set(3, {
        ...responsive,
        publication: {
          pr: 42,
          url: 'https://github.com/rafaeltab/wallpaperdb/pull/42',
          commit: head,
        },
        delivery: { stage: 'ci', commit: head, active: false, ready: onPr, landed: !onPr },
      });
      const candidate = onPr
        ? {
            ...issue(2),
            blockers: [3],
            prerequisite: {
              base: head,
              prBase: 'factory/issue-3',
              evidence: 'Verified passing checks',
            },
          }
        : issue(2);
      factory.setIssues([issue(1), candidate, issue(3)]);
      if (onPr) {
        factory.setAvailableCode([{ issue: 3, pr: 42, commit: head }], 42);
        factory.setObservedBase({ open: true, head });
      }
      const next = implementationAction('next', 2);
      factory.proposeActions([
        onPr ? { ...next, base: { kind: 'pr', issue: 3, pr: 42, head } } : next,
      ]);
      factory.duringPlan(() =>
        factory.setIssues([issue(1), { ...candidate, blockersReady: false }, issue(3)])
      );
      const accepted = await factory.run((scheduler) => scheduler.tick(base));
      expect(accepted.state.actions).toContainEqual({
        action: expect.objectContaining({ id: 'next' }),
        state: 'queued',
      });
      await factory.run((scheduler) =>
        scheduler.configure({
          revision: factory.snapshot().revision,
          concurrency: 2,
          allowance: 3,
          paused: false,
        })
      );
      const started = Effect.runSync(Deferred.make<void>());
      factory.setIssues([issue(1), candidate, issue(3)]);
      factory.gateStatus((issue) => (issue === 1 ? Deferred.await(started) : Effect.void));
      factory.gateLaunch((issue) =>
        issue === 2 ? Deferred.succeed(started, undefined).pipe(Effect.asVoid) : Effect.void
      );
      await factory.run((scheduler) =>
        scheduler.tick(base).pipe(Effect.timeout('2 seconds'), Effect.orDie)
      );
      expect([...factory.launches].sort((a, b) => a - b)).toEqual([1, 2, 3]);
      expect(factory.statuses.get(2)).toMatchObject({ intent: { base: onPr ? head : base } });
    } finally {
      await factory.runtime.dispose();
    }
  }
);

it(
  'bounds base preflight and journal reads when a retained queue competes for one slot',
  capabilityTests,
  async () => {
    const factory = fixture();
    const candidates = Array.from({ length: 48 }, (_, index) => issue(index + 1));
    factory.setIssues(candidates);
    factory.proposeActions(
      candidates.map(({ number }) => implementationAction(`work-${number}`, number))
    );
    factory.duringPlan(() =>
      factory.setIssues(candidates.map((candidate) => ({ ...candidate, blockersReady: false })))
    );
    try {
      await factory.run((scheduler) =>
        scheduler.configure({
          revision: -1,
          concurrency: candidates.length,
          allowance: candidates.length,
          paused: false,
        })
      );
      const queued = await factory.run((scheduler) => scheduler.tick(base));
      expect(queued.state.actions?.filter(({ state }) => state === 'queued')).toHaveLength(
        candidates.length
      );
      await factory.run((scheduler) =>
        scheduler.configure({
          revision: factory.snapshot().revision,
          concurrency: 1,
          allowance: candidates.length,
          paused: false,
        })
      );
      let inspected = 0;
      factory.setIssues(candidates);
      factory.gateInspection(() =>
        Effect.sync(() => {
          inspected += 1;
        })
      );
      const readsBeforeTick = factory.scheduleReads();
      await factory.run((scheduler) => scheduler.tick(base));
      expect(factory.launches).toHaveLength(1);
      expect(inspected).toBeLessThanOrEqual(4);
      expect(factory.scheduleReads() - readsBeforeTick).toBeLessThan(32);
    } finally {
      await factory.runtime.dispose();
    }
  }
);

it.each([
  { concurrency: 2, allowance: 2, duringJoin: [2] },
  { concurrency: 1, allowance: 2, duringJoin: [] },
  { concurrency: 2, allowance: 1, duringJoin: [] },
])(
  'honors retained join reservations with concurrency $concurrency and allowance $allowance',
  capabilityTests,
  async ({ concurrency, allowance, duringJoin }) => {
    const factory = fixture();
    factory.setIssues([
      issue(2),
      { ...issue(5), blockers: [3, 4], blockersReady: false, joinRequired: true },
    ]);
    try {
      await Effect.runPromise(
        factory.store.save({
          ...factory.snapshot(),
          revision: 0,
          concurrency,
          allowance,
          cycle: {
            requestId: 'retained-join',
            startedAt: 1,
            concurrency,
            allowance,
            selected: [{ issue: 5, reason: 'Existing selection', includeCodeFromIssues: [3, 4] }],
          },
          actions: [{ action: implementationAction('independent', 2), state: 'queued' }],
        })
      );
      await factory.run((scheduler) => scheduler.tick(base));
      expect(factory.preparations).toEqual([5]);
      expect(factory.launches).toEqual(duringJoin);
      expect(factory.snapshot().cycle?.requestId).toBe('retained-join');

      factory.prepareSucceeds();
      await factory.run((scheduler) => scheduler.tick(base));
      expect(factory.launches).toEqual([...duringJoin, 5]);
      expect(factory.snapshot().cycle).toBeUndefined();
    } finally {
      await factory.runtime.dispose();
    }
  }
);

it(
  'uses a published rebase result as the destination of the next PR before CI is ready',
  capabilityTests,
  async () => {
    const firstHead = 'b'.repeat(40);
    const secondHead = 'c'.repeat(40);
    const factory = fixture(
      undefined,
      {},
      {
        advance: ({ topic, destination }) =>
          Effect.succeed({
            kind: 'published',
            result: {
              pr: topic.pr,
              url: `https://github.com/rafaeltab/wallpaperdb/pull/${topic.pr}`,
              head: topic.pr === 42 ? firstHead : secondHead,
              branch: `issue-${topic.pr}`,
              previousHead: topic.head,
              previousTarget: 'main',
              target:
                destination.kind === 'branch' ? destination.branch : `issue-${destination.pr}`,
              onto: destination.kind === 'branch' ? base : destination.head,
              previousChecks: [],
            },
          }),
      }
    );
    // There are existing open PRs and no new implementation candidates.
    factory.setIssues([
      { ...issue(3), labels: [] },
      { ...issue(4), labels: [] },
    ]);
    factory.setAvailableCode(
      [
        { issue: 3, pr: 42, commit: base },
        { issue: 4, pr: 43, commit: base },
      ],
      42
    );
    factory.proposeActions([
      {
        kind: 'rebase',
        id: 'first-rebase',
        reason: 'Move the predecessor',
        dependsOn: [],
        topic: { kind: 'pr', pr: 42, head: base },
        destination: { kind: 'branch', branch: 'main' },
      },
      {
        kind: 'rebase',
        id: 'second-rebase',
        reason: 'Rebase on its published head',
        dependsOn: ['first-rebase'],
        topic: { kind: 'pr', pr: 43, head: base },
        destination: { kind: 'action', id: 'first-rebase' },
      },
    ]);
    try {
      const snapshot = await factory.run((scheduler) => scheduler.tick(base));
      expect(snapshot.state.actions).toMatchObject([
        { state: 'published', result: { pr: 42, head: firstHead } },
        {
          state: 'published',
          result: { pr: 43, head: secondHead, rebase: { target: 'issue-42', onto: firstHead } },
        },
      ]);
      expect(snapshot.state.admissions).toEqual([]);
    } finally {
      await factory.runtime.dispose();
    }
  }
);

it.each(['branch', 'pr'] as const)(
  'reconciles an uncertain publication before rewriting its pinned %s destination',
  capabilityTests,
  async (kind) => {
    const topicHead = 'b'.repeat(40);
    const rewrittenBase = 'c'.repeat(40);
    let recover = false;
    const comparisons = {
      expectedHead: base,
      boundary: base,
      previousTarget: 'old-base',
      checks: [],
    };
    const factory = fixture(
      undefined,
      {},
      {
        advance: ({ topic, destination }, progress) =>
          Effect.sync<RebaseOutcome>(() => {
            if (!progress)
              return {
                kind: 'checkpoint',
                progress: {
                  phase: 'pinned',
                  comparison: {
                    ...comparisons,
                    onto: base,
                    branch: `topic-${topic.pr}`,
                    target:
                      destination.kind === 'branch'
                        ? destination.branch
                        : `topic-${destination.pr}`,
                  },
                },
              };
            if (progress.phase === 'pinned')
              return {
                kind: 'checkpoint',
                progress: { ...progress, phase: 'replayed', head: rewrittenBase },
              };
            if (progress.phase !== 'replayed' || (topic.pr === 42 && !recover))
              return { kind: 'pending' };
            return {
              kind: 'published',
              result: {
                pr: topic.pr,
                url: `https://github.com/rafaeltab/wallpaperdb/pull/${topic.pr}`,
                head: progress.head,
                onto: progress.comparison.onto,
                branch: progress.comparison.branch,
                target: progress.comparison.target,
                previousHead: base,
                previousTarget: 'old-base',
                previousChecks: [],
              },
            };
          }),
      }
    );
    const queuedRewrite = (pr: number, id: string) => ({
      state: 'queued' as const,
      action: {
        kind: 'rebase' as const,
        id,
        reason: 'Move a published pull request',
        dependsOn: [],
        topic: { kind: 'pr' as const, pr, head: base },
        destination: { kind: 'branch' as const, branch: 'main' },
      },
    });
    const destination = kind === 'pr' ? { kind, pr: 43, head: base } : { kind, branch: 'topic-43' };
    factory.setIssues([]);
    factory.retainPublicationBranches(['topic-45']);
    try {
      expect(
        await Effect.runPromise(
          factory.store.save({
            ...factory.snapshot(),
            revision: 0,
            actions: [
              {
                state: 'running',
                action: { ...queuedRewrite(42, 'uncertain').action, destination },
                progress: {
                  phase: 'replayed',
                  comparison: {
                    ...comparisons,
                    onto: base,
                    branch: 'topic-42',
                    target: 'topic-43',
                  },
                  head: topicHead,
                },
              },
              queuedRewrite(43, 'move-base'),
              queuedRewrite(44, 'independent'),
              queuedRewrite(45, 'retained'),
            ],
          })
        )
      ).toBe(true);

      const waiting = await factory.run((scheduler) => scheduler.tick(base));
      expect(waiting.state.actions).toMatchObject([
        { action: { id: 'uncertain' }, state: 'running' },
        { action: { id: 'move-base' }, state: 'queued' },
        { action: { id: 'independent' }, state: 'published' },
        { action: { id: 'retained' }, state: 'queued' },
      ]);

      recover = true;
      factory.retainPublicationBranches([]);
      await factory.reopen();
      const reconciled = await factory.run((scheduler) => scheduler.tick(base));
      expect(reconciled.state.actions).toMatchObject([
        { action: { id: 'uncertain' }, state: 'published', result: { head: topicHead } },
        { action: { id: 'move-base' }, state: 'published', result: { head: rewrittenBase } },
        { action: { id: 'independent' }, state: 'published' },
        { action: { id: 'retained' }, state: 'published' },
      ]);
    } finally {
      await factory.runtime.dispose();
    }
  }
);

it(
  'publishes a disjoint rebase while a competing topic reservation is still replaying',
  capabilityTests,
  async () => {
    const releaseReplay = Effect.runSync(Deferred.make<void>());
    const bothSavesStarted = Effect.runSync(Deferred.make<void>());
    const competingPins = new Set<string>();
    const head = 'c'.repeat(40);
    const factory = fixture(
      undefined,
      {},
      {
        advance: ({ topic, destination }, progress) => {
          if (!progress) {
            if (destination.kind !== 'branch') return Effect.die('Expected branch destination');
            const checkpoint = {
              kind: 'checkpoint',
              progress: {
                phase: 'pinned',
                comparison: {
                  branch: `topic-${topic.pr}`,
                  expectedHead: topic.head,
                  previousTarget: 'main',
                  target: destination.branch,
                  boundary: base,
                  onto: base,
                  checks: [],
                },
              },
            } as const;
            return topic.pr === 42
              ? Effect.succeed(checkpoint)
              : Deferred.await(bothSavesStarted).pipe(Effect.as(checkpoint));
          }
          if (topic.pr === 42)
            return Deferred.await(releaseReplay).pipe(Effect.as({ kind: 'pending' } as const));
          if (progress.phase === 'pinned')
            return Effect.succeed({
              kind: 'checkpoint',
              progress: { ...progress, phase: 'replayed', head },
            });
          return Effect.succeed({
            kind: 'published',
            result: {
              pr: topic.pr,
              url: `https://github.com/rafaeltab/wallpaperdb/pull/${topic.pr}`,
              branch: progress.comparison.branch,
              head,
              previousHead: topic.head,
              previousTarget: 'main',
              target: progress.comparison.target,
              onto: base,
              previousChecks: [],
            },
          });
        },
      }
    );
    factory.setIssues([]);
    const proposal = (id: string, pr: number): ProposedAction => ({
      kind: 'rebase',
      id,
      reason: 'Move a published pull request',
      dependsOn: [],
      topic: { kind: 'pr', pr, head: base },
      destination: { kind: 'branch', branch: `destination-${id}` },
    });
    try {
      expect(
        await Effect.runPromise(
          factory.store.save({
            ...factory.snapshot(),
            revision: 0,
            actions: [
              { state: 'queued', action: proposal('slow', 42) },
              { state: 'queued', action: proposal('competitor', 42) },
              { state: 'queued', action: proposal('independent', 43) },
            ],
          })
        )
      ).toBe(true);
      factory.beforeSave((next) =>
        Effect.gen(function* () {
          const competitor = next.actions?.find(
            (record) =>
              record.state === 'running' &&
              record.action.kind === 'rebase' &&
              record.action.topic.kind === 'pr' &&
              record.action.topic.pr === 42
          );
          if (next.revision !== 1 || !competitor) return;
          competingPins.add(competitor.action.id);
          if (competingPins.size === 2) yield* Deferred.succeed(bothSavesStarted, undefined);
          yield* Deferred.await(bothSavesStarted);
        })
      );
      const ticking = factory.run((scheduler) => scheduler.tick(base));
      try {
        await vi.waitFor(
          () => {
            const actions = factory.snapshot().actions ?? [];
            expect(actions[2]).toMatchObject({ state: 'published', result: { pr: 43, head } });
            expect(
              actions
                .slice(0, 2)
                .map(({ state }) => state)
                .sort()
            ).toEqual(['queued', 'running']);
          },
          { timeout: 1000, interval: 10 }
        );
      } finally {
        await Effect.runPromise(Deferred.succeed(bothSavesStarted, undefined));
        await Effect.runPromise(Deferred.succeed(releaseReplay, undefined));
        await ticking;
      }
    } finally {
      await factory.runtime.dispose();
    }
  }
);

it(
  'retries a rebase when its branch reservation clears during the same pass',
  capabilityTests,
  async () => {
    const releaseOwner = Effect.runSync(Deferred.make<void>());
    const releaseOthers = Effect.runSync(Deferred.make<void>());
    const head = 'c'.repeat(40);
    const comparison = (pr: number, target: string) => ({
      expectedHead: base,
      boundary: base,
      onto: base,
      branch: `topic-${pr}`,
      previousTarget: 'main',
      target,
      checks: [],
    });
    const published = (pr: number, target: string): RebaseOutcome => ({
      kind: 'published',
      result: {
        pr,
        url: `https://github.com/rafaeltab/wallpaperdb/pull/${pr}`,
        head,
        branch: `topic-${pr}`,
        previousHead: base,
        previousTarget: 'main',
        target,
        onto: base,
        previousChecks: [],
      },
    });
    const factory = fixture(
      undefined,
      {},
      {
        advance: ({ topic, destination }, progress) => {
          if (destination.kind !== 'branch') return Effect.die('Expected branch destination');
          if (topic.pr === 41)
            return Deferred.await(releaseOwner).pipe(
              Effect.as(published(topic.pr, destination.branch))
            );
          if (topic.pr === 43 || topic.pr === 44)
            return Deferred.await(releaseOthers).pipe(Effect.as({ kind: 'pending' } as const));
          if (topic.pr === 45) return Effect.succeed(published(topic.pr, destination.branch));
          if (!progress)
            return Effect.succeed({
              kind: 'checkpoint',
              progress: { phase: 'pinned', comparison: comparison(topic.pr, destination.branch) },
            });
          if (progress.phase === 'pinned')
            return Effect.succeed({
              kind: 'checkpoint',
              progress: { ...progress, phase: 'replayed', head },
            });
          return Effect.succeed(published(topic.pr, destination.branch));
        },
      }
    );
    const action = (pr: number, target: string): ProposedAction => ({
      kind: 'rebase',
      id: `rebase-${pr}`,
      reason: 'Move a published pull request',
      dependsOn: [],
      topic: { kind: 'pr', pr, head: base },
      destination: { kind: 'branch', branch: target },
    });
    factory.setIssues([]);
    try {
      expect(
        await Effect.runPromise(
          factory.store.save({
            ...factory.snapshot(),
            revision: 0,
            actions: [
              {
                state: 'running',
                action: action(41, 'base-41'),
                progress: { phase: 'replayed', comparison: comparison(41, 'base-41'), head },
              },
              { state: 'queued', action: action(42, 'topic-41') },
              { state: 'queued', action: action(43, 'base-43') },
              { state: 'queued', action: action(44, 'base-44') },
              { state: 'queued', action: action(45, 'base-45') },
            ],
          })
        )
      ).toBe(true);
      const ticking = factory.run((scheduler) => scheduler.tick(base));
      try {
        // The fifth action can run only after the competing pin has yielded its worker.
        await vi.waitFor(() => expect(factory.snapshot().actions?.[4]?.state).toBe('published'));
        expect(factory.snapshot().actions?.[1]?.state).toBe('queued');
        await Effect.runPromise(Deferred.succeed(releaseOwner, undefined));
        await vi.waitFor(() => {
          expect(factory.snapshot().actions?.[1]).toMatchObject({
            state: 'published',
            result: { pr: 42, head },
          });
        });
      } finally {
        await Effect.runPromise(Deferred.succeed(releaseOwner, undefined));
        await Effect.runPromise(Deferred.succeed(releaseOthers, undefined));
        await ticking;
      }
    } finally {
      await factory.runtime.dispose();
    }
  }
);

it.each([
  {
    name: 'direct implementation dependency',
    reason: 'Direct implementation dependencies are forbidden',
  },
  {
    name: 'untracked included code',
    reason: 'Unfinished included implementation is missing from rebase dependencies',
  },
  {
    name: 'required code linked only through a separate rebase',
    reason: 'Unfinished included implementation is missing from rebase dependencies',
  },
  {
    name: 'required code linked only by rebase ordering',
    reason: 'Unfinished included implementation is missing from rebase dependencies',
  },
  {
    name: 'required code in the replayed topic’s previous destination',
    reason: 'Unfinished included implementation is missing from rebase dependencies',
  },
  {
    name: 'unpublished included code outside the plan',
    reason: 'Included issue lacks a publication or action predecessor',
  },
  {
    name: 'closed included issue without a publication',
    reason: 'Included issue lacks a publication or action predecessor',
  },
  {
    name: 'included issue with ambiguous publications',
    reason: 'Included issue lacks a publication or action predecessor',
  },
  { name: 'unrelated direct PR', reason: 'Implementation base names the wrong topic issue' },
  { name: 'new mandatory blocker', reason: 'Issue requirements changed during planning' },
] as const)('rejects a later proposal with $name', capabilityTests, async ({ name, reason }) => {
  const factory = fixture();
  const issues = [issue(1), issue(2), issue(3), issue(4)];
  factory.setIssues(issues);
  try {
    await factory.run((scheduler) =>
      scheduler.configure({ revision: -1, concurrency: 2, allowance: 3, paused: false })
    );
    factory.proposeActions([implementationAction('work-a', 1), implementationAction('work-b', 2)]);
    await factory.run((scheduler) => scheduler.tick(base));

    if (name === 'direct implementation dependency') {
      factory.proposeActions([implementationAction('invalid', 3, ['work-a'])]);
    } else {
      if (name === 'unrelated direct PR') {
        factory.setAvailableCode([{ issue: 4, pr: 44, commit: base }], 44);
        const topicMention = {
          ...issue(1),
          metadata: {
            number: 1,
            url: issue(1).url,
            title: issue(1).title,
            open: true,
            candidate: true,
            labels: issue(1).labels,
            assignees: [],
            projectStatus: null,
            projectPriority: null,
            projectSize: null,
            commentCount: 0,
            blockers: [],
            parents: [],
            pullRequests: [
              {
                number: 44,
                url: 'https://github.com/rafaeltab/wallpaperdb/pull/44',
                state: 'OPEN' as const,
              },
            ],
          },
        };
        factory.setIssues([topicMention, issue(2), issue(3), issue(4)]);
      }
      if (name === 'closed included issue without a publication')
        factory.setIssues([issue(1), issue(2), issue(3), { ...issue(4), open: false }]);
      if (name === 'included issue with ambiguous publications')
        factory.setAvailableCode(
          [
            { issue: 4, pr: 44, commit: base },
            { issue: 4, pr: 45, commit: base },
          ],
          44
        );
      const direct = name === 'unrelated direct PR';
      const separate = name === 'required code linked only through a separate rebase';
      const ordering = name === 'required code linked only by rebase ordering';
      const replay = name === 'required code in the replayed topic’s previous destination';
      const moveB: ProposedAction = {
        id: 'move-b',
        kind: 'rebase',
        reason: 'Rebase B separately',
        dependsOn: ['work-b'],
        topic: { kind: 'action', id: 'work-b' },
        destination: { kind: 'branch', branch: 'other-release' },
      };
      const previousStack: ProposedAction = {
        id: 'previous-stack',
        kind: 'rebase',
        reason: 'Stack A onto B before moving it elsewhere',
        dependsOn: ['work-a', 'work-b'],
        topic: { kind: 'action', id: 'work-a' },
        destination: { kind: 'action', id: 'work-b' },
      };
      const topic = direct
        ? { kind: 'pr' as const, pr: 44, head: base }
        : { kind: 'action' as const, id: replay ? previousStack.id : 'work-a' };
      factory.proposeActions([
        ...(separate || ordering ? [moveB] : []),
        ...(replay ? [previousStack] : []),
        {
          id: 'move-a',
          kind: 'rebase',
          reason: 'Move the topic to the release branch',
          dependsOn: [
            ...(topic.kind === 'action' ? [topic.id] : []),
            ...(ordering ? [moveB.id] : []),
          ],
          topic,
          destination: { kind: 'branch', branch: 'release' },
        },
        {
          ...implementationAction('consumer', 3, separate ? ['move-a', 'move-b'] : ['move-a']),
          base: {
            kind: 'action',
            id: 'move-a',
            issue: 1,
            ...(name === 'untracked included code' || separate || ordering || replay
              ? { includes: [2] }
              : {}),
            ...(name === 'unpublished included code outside the plan' ||
            name === 'closed included issue without a publication' ||
            name === 'included issue with ambiguous publications'
              ? { includes: [4] }
              : {}),
          },
        },
      ]);
      if (name === 'new mandatory blocker')
        factory.duringPlan(() =>
          factory.setIssues([issue(1), issue(2), { ...issue(3), blockers: [4] }, issue(4)])
        );
    }

    const preview = await factory.runtime.runPromise(
      Effect.flatMap(Plan, (plan) => plan.preview())
    );
    expect(preview.rejected).toContainEqual({
      issue: name === 'new mandatory blocker' ? 3 : 0,
      reason,
    });
    expect(preview.additions ?? []).toEqual([]);
    if (name === 'included issue with ambiguous publications') {
      factory.setAvailableCode([{ issue: 4, pr: 44, commit: base }], 44);
      const unambiguous = await factory.runtime.runPromise(
        Effect.flatMap(Plan, (plan) => plan.preview())
      );
      expect(unambiguous.rejected).toEqual([]);
      expect(unambiguous.additions?.map(({ id }) => id)).toEqual(['move-a', 'consumer']);
    }
    expect([...factory.launches].sort()).toEqual([1, 2]);
  } finally {
    await factory.runtime.dispose();
  }
});

it(
  'accepts unfinished code supplied through a rebase destination chain',
  capabilityTests,
  async () => {
    const factory = fixture();
    try {
      await factory.run((scheduler) =>
        scheduler.configure({ revision: -1, concurrency: 2, allowance: 3, paused: false })
      );
      factory.proposeActions([
        implementationAction('work-a', 1),
        implementationAction('work-b', 2),
      ]);
      await factory.run((scheduler) => scheduler.tick(base));
      factory.proposeActions([
        {
          id: 'move-b',
          kind: 'rebase',
          reason: 'Prepare B before moving A onto it',
          dependsOn: ['work-b'],
          topic: { kind: 'action', id: 'work-b' },
          destination: { kind: 'branch', branch: 'release' },
        },
        {
          id: 'move-a',
          kind: 'rebase',
          reason: 'Stack A onto the resulting B',
          dependsOn: ['work-a', 'move-b'],
          topic: { kind: 'action', id: 'work-a' },
          destination: { kind: 'action', id: 'move-b' },
        },
        {
          ...implementationAction('consumer', 3, ['move-a']),
          base: { kind: 'action', id: 'move-a', issue: 1, includes: [2] },
        },
      ]);
      const transitive = await factory.runtime.runPromise(
        Effect.flatMap(Plan, (plan) => plan.preview())
      );
      expect(transitive.rejected).toEqual([]);
      expect(transitive.additions?.map(({ id }) => id)).toEqual(['move-b', 'move-a', 'consumer']);
    } finally {
      await factory.runtime.dispose();
    }
  }
);

it(
  'rejects an action base when its retained predecessor is outside current planning context',
  capabilityTests,
  async () => {
    const f = fixture();
    try {
      await f.run((scheduler) =>
        scheduler.configure({ revision: -1, concurrency: 2, allowance: 3, paused: false })
      );
      const current = f.snapshot();
      expect(
        await Effect.runPromise(
          f.store.save({
            ...current,
            revision: current.revision + 1,
            actions: [{ state: 'queued', action: implementationAction('predecessor', 1) }],
          })
        )
      ).toBe(true);
      f.setIssues([issue(2)]);
      f.proposeActions([
        {
          id: 'moved',
          kind: 'rebase',
          reason: 'Prepare the queued predecessor on the release branch',
          dependsOn: ['predecessor'],
          topic: { kind: 'action', id: 'predecessor' },
          destination: { kind: 'branch', branch: 'release' },
        },
        {
          ...implementationAction('consumer', 2, ['moved']),
          base: { kind: 'action', id: 'moved', issue: 1, includes: [] },
        },
      ]);
      const preview = await f.runtime.runPromise(Effect.flatMap(Plan, (plan) => plan.preview()));
      expect(preview.rejected).toEqual([{ issue: 2, reason: 'Unknown included issue' }]);
      expect(preview.additions).toEqual([]);
    } finally {
      await f.runtime.dispose();
    }
  }
);

it.each(['destination', 'topic'] as const)(
  'checks inherited code when C is the rebase %s',
  capabilityTests,
  async (role) => {
    const factory = fixture();
    const cIsDestination = role === 'destination';
    try {
      await factory.run((scheduler) =>
        scheduler.configure({ revision: -1, concurrency: 2, allowance: 4, paused: false })
      );
      factory.proposeActions([
        implementationAction('work-a', 1),
        implementationAction('work-b', 2),
      ]);
      await factory.run((scheduler) => scheduler.tick(base));
      factory.proposeActions([
        {
          id: 'move-b',
          kind: 'rebase',
          reason: 'Prepare B as the base for C',
          dependsOn: ['work-b'],
          topic: { kind: 'action', id: 'work-b' },
          destination: { kind: 'branch', branch: 'release' },
        },
        {
          ...implementationAction('work-c', 3, ['move-b']),
          base: { kind: 'action', id: 'move-b', issue: 2 },
        },
        {
          id: 'stack',
          kind: 'rebase',
          reason: 'Stack the two published PRs',
          dependsOn: ['work-a', 'work-c'],
          topic: { kind: 'action', id: cIsDestination ? 'work-a' : 'work-c' },
          destination: { kind: 'action', id: cIsDestination ? 'work-c' : 'work-a' },
        },
        {
          ...implementationAction('consumer', 4, ['stack']),
          base: {
            kind: 'action',
            id: 'stack',
            issue: cIsDestination ? 1 : 3,
            includes: cIsDestination ? [2, 3] : [1, 2],
          },
        },
      ]);
      const preview = await factory.runtime.runPromise(
        Effect.flatMap(Plan, (plan) => plan.preview())
      );
      if (cIsDestination) {
        expect(preview.rejected).toEqual([]);
        expect(preview.additions?.map(({ id }) => id)).toEqual([
          'move-b',
          'work-c',
          'stack',
          'consumer',
        ]);
      } else {
        expect(preview.rejected).toEqual([
          {
            issue: 0,
            reason: 'Unfinished included implementation is missing from rebase dependencies',
          },
        ]);
        expect(preview.additions).toEqual([]);
      }
    } finally {
      await factory.runtime.dispose();
    }
  }
);

it.each([
  { condition: 'verified', observed: [{ issue: 1, pr: 42 }], rejected: false },
  { condition: 'unknown', observed: [], rejected: true },
  { condition: 'lost during planning', observed: [{ issue: 1, pr: 42 }], rejected: true },
  { condition: 'lost during verification', observed: [{ issue: 1, pr: 42 }], rejected: true },
] as const)(
  'checks retained PR ownership while CI is pending ($condition)',
  capabilityTests,
  async ({ condition, observed, rejected }) => {
    const factory = fixture();
    const head = 'b'.repeat(40);
    try {
      expect(
        await Effect.runPromise(
          factory.store.save({
            ...factory.snapshot(),
            revision: 0,
            actions: [
              {
                state: 'published',
                action: {
                  id: 'move',
                  kind: 'rebase',
                  reason: 'Move a published direct PR',
                  dependsOn: [],
                  topic: { kind: 'pr', pr: 42, head: base },
                  destination: { kind: 'branch', branch: 'release' },
                },
                result: {
                  kind: 'published-pr',
                  pr: 42,
                  url: 'https://github.com/rafaeltab/wallpaperdb/pull/42',
                  head,
                  rebase: {
                    branch: 'topic',
                    previousTarget: 'main',
                    target: 'release',
                    previousHead: base,
                    onto: base,
                    previousChecks: [],
                  },
                },
              },
            ],
          })
        )
      ).toBe(true);
      factory.setPublicationSources(observed);
      if (condition === 'lost during planning')
        factory.duringPlan(() => factory.setPublicationSources([]));
      const actions: ProposedAction[] = [
        {
          ...implementationAction('consumer', 2, ['move']),
          base: { kind: 'action', id: 'move', issue: 1 },
        },
      ];
      if (condition === 'lost during verification') {
        actions.push(implementationAction('concrete', 3));
        factory.duringVerification(() => factory.setPublicationSources([]));
      }
      factory.proposeActions(actions);
      const preview = await factory.runtime.runPromise(
        Effect.flatMap(Plan, (plan) => plan.preview())
      );
      expect(preview.input.publicationSources).toEqual(observed);
      expect(preview.input.availableCode ?? []).toEqual([]);
      expect(preview.rejected).toEqual(
        rejected
          ? [
              {
                issue: 0,
                reason: 'Implementation base names the wrong topic issue',
              },
            ]
          : []
      );
      expect(preview.additions?.map(({ id }) => id)).toEqual(rejected ? [] : ['consumer']);
      expect(factory.launches).toEqual([]);
    } finally {
      await factory.runtime.dispose();
    }
  }
);

it(
  'extends running siblings with a rebase and starts its consumer only on eligible rewritten code',
  capabilityTests,
  async () => {
    const headA = 'b'.repeat(40);
    const headB = 'c'.repeat(40);
    const rewritten = 'd'.repeat(40);
    const factory = fixture(
      undefined,
      {},
      {
        advance: ({ topic, destination }) =>
          Effect.sync(() => {
            expect(topic).toEqual({ kind: 'pr', pr: 42, head: headB });
            expect(destination).toEqual({ kind: 'pr', pr: 41, head: headA });
            return {
              kind: 'published',
              result: {
                pr: 42,
                url: 'https://github.com/rafaeltab/wallpaperdb/pull/42',
                branch: 'B',
                head: rewritten,
                previousHead: headB,
                previousTarget: 'main',
                target: 'A',
                onto: headA,
                previousChecks: [],
              },
            } as const;
          }),
      }
    );
    const blockedConsumer = { ...issue(3), blockers: [1, 2], blockersReady: false };
    const inspectedPrerequisites: (readonly number[])[] = [];
    factory.gateInspection((number, candidate) =>
      Effect.sync(() => {
        if (number === 3 && candidate?.explicit)
          inspectedPrerequisites.push(candidate.includeCodeFromIssues ?? []);
      })
    );
    const publish = (number: number, pr: number, commit: string) => {
      const job = factory.statuses.get(number);
      if (job?.kind !== 'job') throw new Error('Missing owning job');
      factory.statuses.set(number, {
        ...job,
        publication: { pr, url: `https://github.com/rafaeltab/wallpaperdb/pull/${pr}`, commit },
      });
    };
    const tick = () => factory.run((scheduler) => scheduler.tick(base));
    try {
      await factory.run((scheduler) =>
        scheduler.configure({ revision: -1, concurrency: 2, allowance: 3, paused: false })
      );
      factory.setIssues([issue(1), issue(2), blockedConsumer]);
      factory.proposeActions([
        implementationAction('work-a', 1),
        implementationAction('work-b', 2),
      ]);
      await tick();
      expect([...factory.launches].sort()).toEqual([1, 2]);

      factory.proposeActions([
        {
          id: 'stack',
          kind: 'rebase',
          reason: 'Stack B on A',
          dependsOn: ['work-a', 'work-b'],
          topic: { kind: 'action', id: 'work-b' },
          destination: { kind: 'action', id: 'work-a' },
        },
        {
          ...implementationAction('consumer', 3, ['stack']),
          base: { kind: 'action', id: 'stack', issue: 2, includes: [1] },
        },
      ]);
      const extension = await factory.runtime.runPromise(
        Effect.flatMap(Plan, (plan) => plan.preview())
      );
      expect(extension.rejected).toEqual([]);
      expect(extension.additions?.map(({ id }) => id)).toEqual(['stack', 'consumer']);
      await tick();
      const actions = () => factory.snapshot().actions;
      expect(actions()).toMatchObject([
        { state: 'running' },
        { state: 'running' },
        { action: { id: 'stack' }, state: 'queued' },
        { action: { id: 'consumer' }, state: 'queued' },
      ]);

      // Subsequent planner cycles have no additions.
      factory.proposeActions([]);
      publish(1, 41, headA);
      await tick();
      expect(actions()?.find(({ action }) => action.id === 'stack')?.state).toBe('queued');

      publish(2, 42, headB);
      factory.setObservedBase({ open: true, head: rewritten });
      await tick();
      expect(actions()?.find(({ action }) => action.id === 'stack')).toMatchObject({
        state: 'published',
        result: { pr: 42, head: rewritten, rebase: { target: 'A', onto: headA } },
      });
      expect(factory.launches).toHaveLength(2);

      const job = factory.statuses.get(2);
      if (job?.kind !== 'job') throw new Error('Missing published job');
      factory.statuses.set(2, {
        ...job,
        intent: { ...job.intent, branch: 'B' },
        delivery: {
          stage: 'ci',
          activity: 'waiting-for-ci',
          commit: rewritten,
          ready: false,
          landed: false,
          pr: {
            kind: 'found',
            url: 'https://github.com/rafaeltab/wallpaperdb/pull/42',
            commit: rewritten,
            ready: false,
            landed: false,
            base: 'A',
          },
        },
      });
      await factory.run((scheduler) =>
        scheduler.configure({
          revision: factory.snapshot().controlsRevision ?? factory.snapshot().revision,
          concurrency: 3,
          allowance: 3,
          paused: false,
        })
      );
      await tick();
      expect(factory.launches).toHaveLength(2);

      const destinationJob = factory.statuses.get(1);
      if (destinationJob?.kind !== 'job') throw new Error('Missing destination job');
      factory.statuses.set(1, {
        ...destinationJob,
        delivery: { stage: 'ci', commit: headA, ready: true, landed: false },
      });
      factory.setAvailableCode(
        [
          { issue: 1, pr: 41, commit: headA },
          { issue: 2, pr: 42, commit: rewritten },
        ],
        42
      );
      factory.setIssues([
        issue(1),
        issue(2),
        {
          ...blockedConsumer,
          blockersReady: true,
          prerequisite: { base: rewritten, prBase: 'B', evidence: 'Eligible rewritten code' },
        },
      ]);
      await tick();
      expect(factory.statuses.get(3)).toMatchObject({
        intent: { base: rewritten, prBase: 'B', basePullRequest: 42 },
      });
      expect(factory.snapshot().admissions.find(({ issue }) => issue === 3)).toMatchObject({
        includeCodeFromIssues: [2, 1],
      });
      expect(inspectedPrerequisites).toContainEqual([2, 1]);
      expect(factory.launches.filter((number) => number === 3)).toHaveLength(1);
    } finally {
      await factory.runtime.dispose();
    }
  }
);

it.each([true, false])(
  'keeps a no-op rebase publication but rejects it as a new implementation base (CI eligible: %s)',
  capabilityTests,
  async (ready) => {
    const head = 'b'.repeat(40);
    const url = 'https://github.com/rafaeltab/wallpaperdb/pull/42';
    const factory = fixture(
      undefined,
      {},
      {
        advance: () =>
          Effect.succeed({
            kind: 'published',
            result: {
              pr: 42,
              url,
              branch: 'A',
              head,
              previousHead: head,
              previousTarget: 'main',
              target: 'main',
              onto: base,
              previousChecks: [],
            },
          }),
      }
    );
    const consume = (id: string): ImplementationAction => ({
      ...implementationAction(id, 2, ['unchanged']),
      base: { kind: 'action', id: 'unchanged', issue: 1 },
    });
    const tick = () => factory.run((scheduler) => scheduler.tick(base));
    try {
      await factory.run((scheduler) =>
        scheduler.configure({ revision: -1, concurrency: 2, allowance: 2, paused: false })
      );
      factory.proposeActions([
        implementationAction('a', 1),
        {
          id: 'unchanged',
          kind: 'rebase',
          reason: 'Ensure A targets main',
          dependsOn: ['a'],
          topic: { kind: 'action', id: 'a' },
          destination: { kind: 'branch', branch: 'main' },
        },
        consume('consumer'),
      ]);
      await tick();
      const owner = factory.statuses.get(1);
      if (owner?.kind !== 'job') throw new Error('Missing owning job');
      factory.statuses.set(1, {
        ...owner,
        publication: { pr: 42, url, commit: head },
        delivery: { stage: 'ci', commit: head, ready, landed: false },
      });
      factory.setAvailableCode([{ issue: 1, pr: 42, commit: head }], 42);
      factory.setIssues([
        issue(1),
        { ...issue(2), prerequisite: { base: head, prBase: 'A', evidence: 'Eligible checks' } },
      ]);
      factory.proposeActions([]);
      await tick();
      expect(factory.snapshot().actions).toMatchObject([
        { state: 'published', result: { pr: 42, head } },
        { state: 'published', result: { pr: 42, head } },
        { state: 'failed', reason: 'Implementation base requires a changed rebase comparison' },
      ]);
      expect(factory.launches).toEqual([1]);

      factory.proposeActions([consume('later-consumer')]);
      const preview = await factory.runtime.runPromise(
        Effect.flatMap(Plan, (plan) => plan.preview())
      );
      expect(preview.rejected).toContainEqual({
        issue: 0,
        reason: 'Implementation base requires a changed rebase comparison',
      });
    } finally {
      await factory.runtime.dispose();
    }
  }
);

it(
  'lets a later plan consume the stable conflict action only after publication',
  capabilityTests,
  async () => {
    const head = 'c'.repeat(40);
    const rewritten = 'd'.repeat(40);
    const url = 'https://github.com/rafaeltab/wallpaperdb/pull/42';
    const comparison = {
      branch: 'topic',
      previousTarget: 'old-base',
      target: 'main',
      expectedHead: head,
      boundary: base,
      onto: base,
      checks: [],
    };
    let publish = false;
    const submittedHeads: string[] = [];
    const factory = fixture(
      undefined,
      {},
      {
        advance: ({ topic, actionId }, progress) => {
          if (topic.head === rewritten)
            return Effect.sync(() => {
              submittedHeads.push(topic.head);
              return { kind: 'pending' } as const;
            });
          if (!progress)
            return Effect.succeed({
              kind: 'checkpoint',
              progress: { phase: 'pinned', comparison },
            });
          if (progress.phase === 'pinned' && actionId)
            return Effect.succeed({
              kind: 'checkpoint',
              progress: { phase: 'conflicted', id: actionId, comparison },
            });
          return Effect.succeed(
            publish
              ? {
                  kind: 'published',
                  result: {
                    pr: 42,
                    url,
                    head: rewritten,
                    branch: 'topic',
                    previousHead: head,
                    previousTarget: 'old-base',
                    target: 'main',
                    onto: base,
                    previousChecks: [],
                    classification: 'complex',
                  },
                }
              : { kind: 'pending' }
          );
        },
      }
    );
    const tick = () => factory.run((scheduler) => scheduler.tick(base));
    try {
      await factory.run((scheduler) =>
        scheduler.configure({ revision: -1, concurrency: 2, allowance: 2, paused: false })
      );
      factory.setIssues([issue(1)]);
      factory.proposeActions([
        implementationAction('topic', 1),
        {
          id: 'move',
          kind: 'rebase',
          reason: 'Move the topic',
          dependsOn: ['topic'],
          topic: { kind: 'action', id: 'topic' },
          destination: { kind: 'branch', branch: 'main' },
        },
      ]);
      await tick();
      const owner = factory.statuses.get(1);
      if (owner?.kind !== 'job') throw new Error('Missing owning job');
      factory.statuses.set(1, { ...owner, publication: { pr: 42, url, commit: head } });
      factory.proposeActions([]);
      await tick();
      const resolution = () =>
        factory.snapshot().actions?.find(({ action }) => action.kind === 'conflict-resolution');
      const id = resolution()?.action.id;
      if (!id) throw new Error('Missing Factory conflict action');
      expect(resolution()).toMatchObject({
        action: { rebase: 'move', dependsOn: [] },
        state: 'running',
      });
      const consumer = { ...issue(3), blockers: [1], blockersReady: false };
      factory.setIssues([issue(1), consumer]);
      factory.proposeActions([
        {
          ...implementationAction('consumer', 3, [id]),
          base: { kind: 'action', id, issue: 1 },
        },
        {
          id: 'restack',
          kind: 'rebase',
          reason: 'Move the resolved topic again',
          dependsOn: [id],
          topic: { kind: 'action', id },
          destination: { kind: 'branch', branch: 'main' },
        },
      ]);
      const preview = await factory.runtime.runPromise(
        Effect.flatMap(Plan, (plan) => plan.preview())
      );
      expect(preview.additions?.map(({ id }) => id)).toEqual(['consumer', 'restack']);
      await tick();
      expect(resolution()).toMatchObject({ action: { id }, state: 'running' });
      expect(submittedHeads).toEqual([]);
      expect(factory.snapshot().actions?.find(({ action }) => action.id === 'restack')?.state).toBe(
        'queued'
      );

      publish = true;
      factory.proposeActions([]);
      factory.setObservedBase({ open: true, head: rewritten });
      await tick();
      expect(resolution()).toMatchObject({
        action: { id },
        state: 'published',
        result: { pr: 42, head: rewritten },
      });
      expect(submittedHeads).toContain(rewritten);
      expect(factory.snapshot().actions?.find(({ action }) => action.id === 'move')).toMatchObject({
        state: 'published',
        result: { head: rewritten, rebase: { classification: 'complex' } },
      });
      expect(factory.launches).toEqual([1]);

      const currentOwner = factory.statuses.get(1);
      if (currentOwner?.kind !== 'job') throw new Error('Missing published job');
      factory.statuses.set(1, {
        ...currentOwner,
        delivery: { stage: 'ci', commit: rewritten, ready: true, landed: false },
      });
      factory.setAvailableCode([{ issue: 1, pr: 42, commit: rewritten }], 42);
      factory.setIssues([
        issue(1),
        {
          ...consumer,
          blockersReady: true,
          prerequisite: { base: rewritten, prBase: 'topic', evidence: 'Fresh passing CI' },
        },
      ]);
      await tick();
      expect(factory.statuses.get(3)).toMatchObject({
        intent: { base: rewritten, prBase: 'topic', basePullRequest: 42 },
      });
    } finally {
      await factory.runtime.dispose();
    }
  }
);

it(
  'reserves one durable concurrency slot for an unresolved conflict',
  capabilityTests,
  async () => {
    const runningAgents = new Set<number>();
    let completedPr: number | undefined;
    const scheduler = () =>
      fixture(
        undefined,
        {},
        {
          advance: ({ topic, actionId, destination }, progress) => {
            if (!actionId || destination.kind !== 'branch')
              return Effect.die('Expected an explicit branch rebase');
            if (!progress)
              return Effect.succeed({
                kind: 'checkpoint',
                progress: {
                  phase: 'pinned',
                  comparison: {
                    branch: `topic-${topic.pr}`,
                    previousTarget: 'old-base',
                    target: destination.branch,
                    expectedHead: topic.head,
                    boundary: base,
                    onto: base,
                    checks: [],
                  },
                },
              });
            if (progress.phase === 'pinned')
              return Effect.succeed({
                kind: 'checkpoint',
                progress: { ...progress, phase: 'conflicted', id: actionId },
              });
            return Effect.sync(() => {
              if (topic.pr === completedPr) {
                runningAgents.delete(topic.pr);
                return { kind: 'failed', reason: 'Resolution cancelled' } as const;
              }
              runningAgents.add(topic.pr);
              return { kind: 'pending' } as const;
            });
          },
        }
      );
    let factory = scheduler();
    const tick = () => factory.run((scheduler) => scheduler.tick(base));
    try {
      const state = factory.snapshot();
      expect(
        await Effect.runPromise(
          factory.store.save({
            ...state,
            revision: state.revision + 1,
            paused: false,
            concurrency: 1,
            allowance: 1,
            actions: [42, 43].map((pr) => ({
              state: 'queued',
              action: {
                kind: 'rebase',
                id: `move-${pr}`,
                reason: 'Move a published PR',
                dependsOn: [],
                topic: { kind: 'pr', pr, head: base },
                destination: { kind: 'branch', branch: `base-${pr}` },
              },
            })),
          })
        )
      ).toBe(true);
      factory.setIssues([issue(1)]);
      factory.proposeActions([implementationAction('implementation', 1)]);
      await tick();
      await tick();
      expect(runningAgents.size).toBe(1);
      expect(factory.launches).toEqual([]);

      const [active] = runningAgents;
      const retained = factory.snapshot();
      const activeId = `move-${active}`;
      const retainedActions = retained.actions ?? [];
      // Put the competing rebase first. It could take the only slot after
      // restart if the committed reservation were only held in memory.
      const actions = [
        ...retainedActions.filter(({ action }) => action.id !== activeId),
        ...retainedActions.filter(({ action }) => action.id === activeId),
      ];
      await factory.runtime.dispose();
      factory = scheduler();
      expect(
        await Effect.runPromise(factory.store.save({ ...retained, actions, revision: 0 }))
      ).toBe(true);
      await tick();
      expect(runningAgents.size).toBe(1);

      [completedPr] = runningAgents;
      await tick();
      expect(runningAgents.size).toBe(1);
      expect(runningAgents.has(completedPr ?? 0)).toBe(false);
      expect(factory.launches).toEqual([]);
    } finally {
      await factory.runtime.dispose();
    }
  }
);

it(
  'rechecks live recovery capacity when a legacy recovery replaces its durable claim',
  capabilityTests,
  async () => {
    const reading = Effect.runSync(Deferred.make<void>());
    const releaseStale = Effect.runSync(Deferred.make<void>());
    const recovery = {
      issue: 7,
      active: true,
      pr: 'https://github.com/rafaeltab/wallpaperdb/pull/70',
      progress: 'Reviewing a retained recovery',
    };
    let launches = 0;
    let reads = 0;
    const factory = fixture(
      undefined,
      {},
      {
        advance: () =>
          Effect.sync(() => {
            launches++;
            return { kind: 'pending' } as const;
          }),
      }
    );
    factory.readRecoveries(() =>
      Effect.suspend(() =>
        ++reads === 1
          ? Deferred.succeed(reading, undefined).pipe(
              Effect.andThen(Deferred.await(releaseStale)),
              Effect.as([])
            )
          : Effect.succeed([recovery])
      )
    );
    try {
      const state = factory.snapshot();
      expect(
        await Effect.runPromise(
          factory.store.save({
            ...state,
            revision: state.revision + 1,
            concurrency: 1,
            recovering: [recovery.issue],
            actions: [
              {
                state: 'running',
                action: {
                  kind: 'rebase',
                  id: 'move',
                  reason: 'Connect the stack',
                  dependsOn: [],
                  topic: { kind: 'pr', pr: 42, head: base },
                  destination: { kind: 'branch', branch: 'main' },
                },
                progress: {
                  phase: 'conflicted',
                  id: 'move',
                  comparison: {
                    branch: 'topic',
                    target: 'main',
                    previousTarget: 'old-base',
                    expectedHead: base,
                    boundary: base,
                    onto: base,
                    checks: [],
                  },
                },
              },
            ],
          })
        )
      ).toBe(true);
      const ticking = factory.run((scheduler) => scheduler.tick(base));
      try {
        await Effect.runPromise(Deferred.await(reading).pipe(Effect.timeout('2 seconds')));
        const observed = await factory.run((scheduler) => scheduler.status());
        expect(observed.recoveries).toEqual([recovery]);
        expect(observed.state.recovering).toEqual([]);
      } finally {
        await Effect.runPromise(Deferred.succeed(releaseStale, undefined));
        await ticking;
      }
      expect(launches).toBe(0);
    } finally {
      await factory.runtime.dispose();
    }
  }
);

it(
  'does not reserve a conflict slot or start recovery when pause wins the save',
  capabilityTests,
  async () => {
    let recoveries = 0;
    const factory = fixture(
      undefined,
      {},
      {
        advance: () =>
          Effect.sync(() => {
            recoveries++;
            return { kind: 'pending' } as const;
          }),
      }
    );
    factory.readRecoveries(() => Effect.succeed([]));
    try {
      const state = factory.snapshot();
      expect(
        await Effect.runPromise(
          factory.store.save({
            ...state,
            revision: state.revision + 1,
            concurrency: 1,
            paused: false,
            actions: [
              {
                state: 'running',
                action: {
                  kind: 'rebase',
                  id: 'move',
                  reason: 'Connect the stack',
                  dependsOn: [],
                  topic: { kind: 'pr', pr: 42, head: base },
                  destination: { kind: 'branch', branch: 'main' },
                },
                progress: {
                  phase: 'conflicted',
                  id: 'move',
                  comparison: {
                    branch: 'topic',
                    target: 'main',
                    previousTarget: 'old-base',
                    expectedHead: base,
                    boundary: base,
                    onto: base,
                    checks: [],
                  },
                },
              },
            ],
          })
        )
      ).toBe(true);
      let pauseWon = false;
      factory.beforeSave((next) =>
        Effect.gen(function* () {
          if (
            pauseWon ||
            !next.actions?.some(
              (entry) =>
                entry.action.id === 'move' && entry.state === 'running' && entry.conflictSlot
            )
          )
            return;
          const current = factory.snapshot();
          pauseWon = yield* factory.store
            .save({
              ...current,
              revision: current.revision + 1,
              controlsRevision: (current.controlsRevision ?? current.revision) + 1,
              paused: true,
            })
            .pipe(Effect.orDie);
        })
      );

      await factory.run((scheduler) => scheduler.tick(base));
      expect(pauseWon).toBe(true);
      expect(factory.snapshot().paused).toBe(true);
      expect(factory.snapshot().actions).toEqual([
        expect.objectContaining({
          action: expect.objectContaining({ id: 'move' }),
          state: 'running',
        }),
      ]);
      expect(factory.snapshot().actions?.[0]).not.toHaveProperty('conflictSlot');
      expect(recoveries).toBe(0);
    } finally {
      await factory.runtime.dispose();
    }
  }
);

it(
  'keeps an uncertain rebase active and replans after a permanent failure',
  capabilityTests,
  async () => {
    let failed = false;
    const factory = fixture(
      undefined,
      {},
      {
        advance: ({ destination }) => {
          if (destination.kind === 'branch' && destination.branch === 'unavailable-base') {
            return failed
              ? Effect.succeed({ kind: 'failed', reason: 'Destination no longer exists' })
              : Effect.fail(new Unavailable({ operation: 'observe-rebase', cause: 'offline' }));
          }
          return Effect.succeed({ kind: 'pending' });
        },
      }
    );
    const tick = () => factory.run((scheduler) => scheduler.tick(base));
    try {
      await factory.run((scheduler) =>
        scheduler.configure({ revision: -1, concurrency: 3, allowance: 4, paused: false })
      );
      factory.proposeActions([
        implementationAction('a', 1),
        implementationAction('b', 2),
        implementationAction('independent', 4),
        {
          id: 'move',
          kind: 'rebase',
          reason: 'Move B to the requested base',
          dependsOn: ['b'],
          topic: { kind: 'action', id: 'b' },
          destination: { kind: 'branch', branch: 'unavailable-base' },
        },
        {
          ...implementationAction('consumer', 3, ['move']),
          base: { kind: 'action', id: 'move', issue: 2 },
        },
        {
          id: 'later-move',
          kind: 'rebase',
          reason: 'Move the downstream PR',
          dependsOn: ['consumer'],
          topic: { kind: 'action', id: 'consumer' },
          destination: { kind: 'branch', branch: 'main' },
        },
      ]);
      await tick();
      for (const [issue, pr] of [
        [1, 41],
        [2, 42],
      ] as const) {
        const job = factory.statuses.get(issue);
        if (job?.kind !== 'job') throw new Error('Missing owning job');
        factory.statuses.set(issue, {
          ...job,
          publication: {
            pr,
            url: `https://github.com/rafaeltab/wallpaperdb/pull/${pr}`,
            commit: base,
          },
        });
      }
      factory.proposeActions([]);
      await tick();
      const actions = () => factory.snapshot().actions;
      expect(actions()).toMatchObject([
        { state: 'published', result: { pr: 41, head: base } },
        { state: 'published', result: { pr: 42, head: base } },
        { action: { id: 'independent' }, state: 'running' },
        { state: 'queued' },
        { state: 'queued' },
        { state: 'queued' },
      ]);

      failed = true;
      await tick();
      expect(actions()).toMatchObject([
        { state: 'published', result: { pr: 41, head: base } },
        { state: 'published', result: { pr: 42, head: base } },
        { action: { id: 'independent' }, state: 'running' },
        { state: 'failed', reason: 'Destination no longer exists' },
        { state: 'failed', reason: 'Dependency move failed' },
        { state: 'failed', reason: 'Dependency move failed' },
      ]);

      factory.proposeActions([
        {
          id: 'replacement',
          kind: 'rebase',
          reason: 'Use the two retained publications',
          dependsOn: ['a', 'b'],
          topic: { kind: 'action', id: 'b' },
          destination: { kind: 'action', id: 'a' },
        },
        {
          ...implementationAction('replacement-consumer', 3, ['replacement']),
          base: { kind: 'action', id: 'replacement', issue: 2 },
        },
      ]);
      const preview = await factory.runtime.runPromise(
        Effect.flatMap(Plan, (plan) => plan.preview())
      );
      expect(preview.additions?.map(({ id }) => id)).toEqual([
        'replacement',
        'replacement-consumer',
      ]);
      expect([...factory.launches].sort()).toEqual([1, 2, 4]);
    } finally {
      await factory.runtime.dispose();
    }
  }
);

it(
  'dispatches across implementation and rebase publications while unrelated work is held',
  capabilityTests,
  async () => {
    const slowRebaseStarted = Effect.runSync(Deferred.make<void>());
    const releaseSlowRebase = Effect.runSync(Deferred.make<void>());
    const releaseOwnerObservation = Effect.runSync(Deferred.make<void>());
    const implementationHead = 'b'.repeat(40);
    const rebasedHead = 'c'.repeat(40);
    const factory = fixture(
      undefined,
      {},
      {
        advance: ({ topic }) =>
          topic.pr === 41
            ? Deferred.succeed(slowRebaseStarted, undefined).pipe(
                Effect.andThen(Deferred.await(releaseSlowRebase)),
                Effect.as({ kind: 'pending' } as const)
              )
            : Effect.sync(() => {
                expect(topic).toEqual({ kind: 'pr', pr: 42, head: implementationHead });
                return {
                  kind: 'published',
                  result: {
                    pr: 42,
                    url: 'https://github.com/rafaeltab/wallpaperdb/pull/42',
                    branch: 'implementation',
                    head: rebasedHead,
                    previousHead: implementationHead,
                    previousTarget: 'old-base',
                    target: 'new-base',
                    onto: base,
                    previousChecks: [],
                  },
                } as const;
              }),
      }
    );
    factory.proposeActions([implementationAction('implementation', 1)]);
    const tick = () => factory.run((scheduler) => scheduler.tick(base));
    try {
      await factory.run((scheduler) =>
        scheduler.configure({ revision: -1, concurrency: 3, allowance: 3, paused: false })
      );
      await tick();
      const owner = factory.statuses.get(1);
      if (owner?.kind !== 'job') throw new Error('Missing owning job');
      factory.statuses.set(1, {
        ...owner,
        publication: {
          pr: 42,
          url: 'https://github.com/rafaeltab/wallpaperdb/pull/42',
          commit: implementationHead,
        },
      });
      const state = factory.snapshot();
      expect(
        await Effect.runPromise(
          factory.store.save({
            ...state,
            revision: state.revision + 1,
            actions: [
              ...(state.actions ?? []),
              {
                state: 'queued',
                action: {
                  kind: 'rebase',
                  id: 'slow',
                  reason: 'Move an unrelated PR',
                  dependsOn: [],
                  topic: { kind: 'pr', pr: 41, head: base },
                  destination: { kind: 'branch', branch: 'main' },
                },
              },
              {
                state: 'queued',
                action: {
                  kind: 'rebase',
                  id: 'move-implementation',
                  reason: 'Move the newly published implementation',
                  dependsOn: ['implementation'],
                  topic: { kind: 'action', id: 'implementation' },
                  destination: { kind: 'branch', branch: 'new-base' },
                },
              },
              {
                state: 'queued',
                action: implementationAction('downstream', 3, ['move-implementation']),
              },
            ],
          })
        )
      ).toBe(true);
      factory.beforeSave((next) =>
        next.actions?.some(
          ({ action, state }) => action.id === 'implementation' && state === 'published'
        )
          ? Deferred.await(slowRebaseStarted)
          : Effect.void
      );
      factory.gateStatus((issue) =>
        issue === 1 ? Deferred.await(releaseOwnerObservation) : Effect.void
      );
      const ticking = tick();
      try {
        await vi.waitFor(
          () => {
            expect(factory.snapshot().actions).toMatchObject([
              { action: { id: 'implementation' }, state: 'published' },
              { action: { id: 'slow' }, state: 'queued' },
              {
                action: { id: 'move-implementation' },
                state: 'published',
                result: { head: rebasedHead },
              },
              { action: { id: 'downstream' }, state: 'running' },
            ]);
            expect(factory.launches).toEqual([1, 3]);
          },
          { timeout: 1000, interval: 10 }
        );
      } finally {
        await Effect.runPromise(Deferred.succeed(slowRebaseStarted, undefined));
        await Effect.runPromise(Deferred.succeed(releaseSlowRebase, undefined));
        await Effect.runPromise(Deferred.succeed(releaseOwnerObservation, undefined));
        await ticking;
      }
    } finally {
      await factory.runtime.dispose();
    }
  }
);

it('finds a durable receipt while all job status readers are held', capabilityTests, async () => {
  const releaseStatuses = Effect.runSync(Deferred.make<void>());
  const head = 'b'.repeat(40);
  const factory = fixture(
    undefined,
    {},
    {
      advance: ({ topic }) =>
        Effect.sync(() => {
          expect(topic).toEqual({ kind: 'pr', pr: 45, head });
          return {
            kind: 'published',
            result: {
              pr: 45,
              url: 'https://github.com/rafaeltab/wallpaperdb/pull/45',
              head,
              branch: 'implementation',
              previousHead: head,
              previousTarget: 'old-base',
              target: 'main',
              onto: base,
              previousChecks: [],
            },
          } as const;
        }),
    }
  );
  const issues = [1, 2, 3, 4, 5];
  factory.setIssues(issues.map(issue));
  factory.proposeActions(issues.map((number) => implementationAction(`work-${number}`, number)));
  const tick = () => factory.run((scheduler) => scheduler.tick(base));
  try {
    await factory.run((scheduler) =>
      scheduler.configure({ revision: -1, concurrency: 5, allowance: 5, paused: false })
    );
    await tick();
    expect([...factory.launches].sort()).toEqual(issues);
    const owner = factory.statuses.get(5);
    if (owner?.kind !== 'job') throw new Error('Missing owning job');
    factory.statuses.set(5, {
      ...owner,
      publication: {
        pr: 45,
        url: 'https://github.com/rafaeltab/wallpaperdb/pull/45',
        commit: head,
      },
    });
    const state = factory.snapshot();
    expect(
      await Effect.runPromise(
        factory.store.save({
          ...state,
          revision: state.revision + 1,
          admissions: [...state.admissions].sort((a, b) => a.issue - b.issue),
          actions: [
            ...(state.actions ?? []),
            {
              state: 'queued',
              action: {
                kind: 'rebase',
                id: 'later-rebase',
                reason: 'Move a published PR',
                dependsOn: ['work-5'],
                topic: { kind: 'action', id: 'work-5' },
                destination: { kind: 'branch', branch: 'main' },
              },
            },
          ],
        })
      )
    ).toBe(true);
    factory.gateStatus((number) => (number < 5 ? Deferred.await(releaseStatuses) : Effect.void));
    const ticking = tick();
    try {
      await vi.waitFor(() => {
        expect(factory.snapshot().actions?.at(-1)).toMatchObject({
          state: 'published',
          result: { pr: 45, head },
        });
      });
    } finally {
      await Effect.runPromise(Deferred.succeed(releaseStatuses, undefined));
      await ticking;
    }
  } finally {
    await factory.runtime.dispose();
  }
});

it(
  'retries implementation admission when an independent rebase saves its checkpoint',
  capabilityTests,
  async () => {
    const attemptingAdmission = Effect.runSync(Deferred.make<void>());
    const replayStarted = Effect.runSync(Deferred.make<void>());
    const releaseReplay = Effect.runSync(Deferred.make<void>());
    const factory = fixture(
      undefined,
      {},
      {
        advance: (_, progress) =>
          progress
            ? Deferred.succeed(replayStarted, undefined).pipe(
                Effect.andThen(Deferred.await(releaseReplay)),
                Effect.as({ kind: 'pending' })
              )
            : Deferred.await(attemptingAdmission).pipe(
                Effect.as({
                  kind: 'checkpoint',
                  progress: {
                    phase: 'pinned',
                    comparison: {
                      branch: 'unrelated-topic',
                      boundary: base,
                      expectedHead: base,
                      previousTarget: 'old-base',
                      target: 'main',
                      onto: base,
                      checks: [],
                    },
                  },
                })
              ),
      }
    );
    try {
      const state = factory.snapshot();
      expect(
        await Effect.runPromise(
          factory.store.save({
            ...state,
            revision: state.revision + 1,
            actions: [
              { state: 'queued', action: implementationAction('implementation', 1) },
              {
                state: 'queued',
                action: {
                  kind: 'rebase',
                  id: 'rebase',
                  reason: 'Move an unrelated PR',
                  dependsOn: [],
                  topic: { kind: 'pr', pr: 42, head: base },
                  destination: { kind: 'branch', branch: 'main' },
                },
              },
            ],
          })
        )
      ).toBe(true);
      factory.beforeSave((next) =>
        next.revision === state.revision + 2 &&
        next.admissions.some((a) => a.actionId === 'implementation')
          ? Deferred.succeed(attemptingAdmission, undefined).pipe(
              Effect.andThen(Deferred.await(replayStarted))
            )
          : Effect.void
      );
      const ticking = factory.run((scheduler) => scheduler.tick(base));
      try {
        await vi.waitFor(() => {
          expect(factory.snapshot().actions).toMatchObject([
            { action: { id: 'implementation' }, state: 'running' },
            { action: { id: 'rebase' }, state: 'running' },
          ]);
          expect(factory.launches).toEqual([1]);
        });
      } finally {
        await Effect.runPromise(Deferred.succeed(attemptingAdmission, undefined));
        await Effect.runPromise(Deferred.succeed(releaseReplay, undefined));
        await ticking;
      }
    } finally {
      await factory.runtime.dispose();
    }
  }
);

it(
  'publishes an independent rebase while retained recovery capacity is unknown',
  capabilityTests,
  async () => {
    const observingRecoveries = Effect.runSync(Deferred.make<void>());
    const releaseRecoveries = Effect.runSync(Deferred.make<void>());
    const factory = fixture(
      undefined,
      {},
      {
        advance: ({ topic }) =>
          Effect.succeed({
            kind: 'published',
            result: {
              pr: topic.pr,
              url: 'https://github.com/rafaeltab/wallpaperdb/pull/42',
              branch: 'unrelated-topic',
              previousHead: topic.head,
              head: topic.head,
              previousTarget: 'old-base',
              target: 'main',
              onto: base,
              previousChecks: [],
            },
          }),
      }
    );
    try {
      const state = factory.snapshot();
      expect(
        await Effect.runPromise(
          factory.store.save({
            ...state,
            revision: state.revision + 1,
            actions: [
              { state: 'queued', action: implementationAction('implementation', 1) },
              {
                state: 'queued',
                action: {
                  kind: 'rebase',
                  id: 'rebase',
                  reason: 'Move an unrelated PR',
                  dependsOn: [],
                  topic: { kind: 'pr', pr: 42, head: base },
                  destination: { kind: 'branch', branch: 'main' },
                },
              },
            ],
          })
        )
      ).toBe(true);
      factory.setRecoveries([
        {
          issue: 4,
          pr: 'https://github.com/rafaeltab/wallpaperdb/pull/44',
          progress: 'Reviewing retained repair',
          active: true,
        },
      ]);
      factory.gateRecoveries(
        Deferred.succeed(observingRecoveries, undefined).pipe(
          Effect.andThen(Deferred.await(releaseRecoveries))
        )
      );
      const ticking = factory.run((scheduler) => scheduler.tick(base));
      try {
        await Effect.runPromise(Deferred.await(observingRecoveries));
        await vi.waitFor(() => {
          expect(factory.snapshot().actions).toMatchObject([
            { action: { id: 'implementation' }, state: 'queued' },
            { action: { id: 'rebase' }, state: 'published', result: { pr: 42, head: base } },
          ]);
          expect(factory.launches).toEqual([]);
        });
      } finally {
        await Effect.runPromise(Deferred.succeed(releaseRecoveries, undefined));
        await ticking;
      }
      expect(factory.launches).toEqual([]);
    } finally {
      await factory.runtime.dispose();
    }
  }
);

it(
  'retries an implementation after observing that another job has freed a slot',
  capabilityTests,
  async () => {
    const releaseObservation = Effect.runSync(Deferred.make<void>());
    const releaseRebase = Effect.runSync(Deferred.make<void>());
    const firstStarted = Effect.runSync(Deferred.make<void>());
    const secondInspected = Effect.runSync(Deferred.make<void>());
    const factory = fixture(
      undefined,
      {},
      {
        advance: () => Deferred.await(releaseRebase).pipe(Effect.as({ kind: 'pending' })),
      }
    );
    try {
      const state = factory.snapshot();
      const prior = { issue: 3, base, includeCodeFromIssues: [], context: '' };
      factory.statuses.set(3, {
        kind: 'job',
        intent: {
          ...prior,
          id: '3',
          branch: 'factory/3',
          expectedStage: 'implementation',
          issueUrl: issue(3).url,
          createdAt: 0,
        },
        elapsedMs: 0,
        execution: { kind: 'absent' },
        delivery: { stage: 'ci', ready: true, landed: false, commit: base },
      });
      expect(
        await Effect.runPromise(
          factory.store.save({
            ...state,
            revision: state.revision + 1,
            concurrency: 2,
            allowance: 3,
            admissions: [prior],
            actions: [
              { state: 'queued', action: implementationAction('first', 1) },
              { state: 'queued', action: implementationAction('second', 2) },
              {
                state: 'queued',
                action: {
                  kind: 'rebase',
                  id: 'rebase',
                  reason: 'Move an unrelated PR',
                  dependsOn: [],
                  topic: { kind: 'pr', pr: 42, head: base },
                  destination: { kind: 'branch', branch: 'main' },
                },
              },
            ],
          })
        )
      ).toBe(true);
      factory.gateStatus((issue) =>
        issue === 3 ? Deferred.await(releaseObservation) : Effect.void
      );
      factory.gateLaunch((issue) =>
        issue === 1 ? Deferred.succeed(firstStarted, undefined).pipe(Effect.asVoid) : Effect.void
      );
      factory.gateInspection((issue) =>
        issue === 2
          ? Deferred.await(firstStarted).pipe(
              Effect.andThen(Deferred.succeed(secondInspected, undefined)),
              Effect.asVoid
            )
          : Effect.void
      );
      const ticking = factory.run((scheduler) => scheduler.tick(base));
      try {
        await Effect.runPromise(Deferred.await(secondInspected).pipe(Effect.timeout('2 seconds')));
        expect(factory.launches).toEqual([1]);
        await Effect.runPromise(Deferred.succeed(releaseObservation, undefined));
        await vi.waitFor(() => {
          expect(factory.launches).toEqual([1, 2]);
          expect(factory.snapshot().actions).toMatchObject([
            { action: { id: 'first' }, state: 'running' },
            { action: { id: 'second' }, state: 'running' },
            { action: { id: 'rebase' }, state: 'queued' },
          ]);
        });
      } finally {
        await Effect.runPromise(Deferred.succeed(releaseObservation, undefined));
        await Effect.runPromise(Deferred.succeed(releaseRebase, undefined));
        await ticking;
      }
    } finally {
      await factory.runtime.dispose();
    }
  }
);

it.each(['after launch', 'during status', 'during the final status sweep'] as const)(
  'dispatches a dependent rebase when its implementation receipt becomes durable %s',
  capabilityTests,
  async (timing) => {
    const receiptRead = Effect.runSync(Deferred.make<void>());
    const ownerInFlight = Effect.runSync(Deferred.make<void>());
    const releaseStatus = Effect.runSync(Deferred.make<void>());
    const releaseRebase = Effect.runSync(Deferred.make<void>());
    const head = 'b'.repeat(40);
    const url = 'https://github.com/rafaeltab/wallpaperdb/pull/42';
    const factory = fixture(
      undefined,
      {},
      {
        advance: ({ topic }) =>
          topic.pr === 41
            ? Deferred.await(releaseRebase).pipe(Effect.as({ kind: 'pending' }))
            : Effect.sync(() => {
                expect(topic).toEqual({ kind: 'pr', pr: 42, head });
                return {
                  kind: 'published',
                  result: {
                    pr: 42,
                    url,
                    head,
                    branch: 'implementation',
                    previousHead: head,
                    previousTarget: 'old-base',
                    target: 'main',
                    onto: base,
                    previousChecks: [],
                  },
                } as const;
              }),
      }
    );
    try {
      const state = factory.snapshot();
      const finalStatus = timing === 'during the final status sweep';
      const existing = timing !== 'after launch';
      const admission = {
        issue: 1,
        base,
        context: '',
        includeCodeFromIssues: [],
        actionId: 'owner',
      };
      if (existing) {
        factory.statuses.set(1, {
          kind: 'job',
          intent: {
            ...admission,
            id: '1',
            branch: 'implementation',
            expectedStage: 'implementation',
            issueUrl: issue(1).url,
            createdAt: 0,
          },
          elapsedMs: 0,
          execution: { kind: 'absent' },
        });
        if (finalStatus) {
          let reads = 0;
          factory.gateStatus(() =>
            Effect.suspend(() =>
              ++reads === 2
                ? Deferred.succeed(ownerInFlight, undefined).pipe(
                    Effect.andThen(Deferred.await(releaseStatus))
                  )
                : Effect.void
            )
          );
        } else {
          factory.afterPublicationRead(() =>
            Deferred.succeed(receiptRead, undefined).pipe(Effect.asVoid)
          );
          factory.gateStatus(() =>
            Deferred.await(receiptRead).pipe(
              Effect.andThen(Deferred.succeed(ownerInFlight, undefined)),
              Effect.andThen(Deferred.await(releaseStatus))
            )
          );
        }
      } else {
        factory.gateLaunch(() => Deferred.succeed(ownerInFlight, undefined).pipe(Effect.asVoid));
      }
      expect(
        await Effect.runPromise(
          factory.store.save({
            ...state,
            revision: state.revision + 1,
            admissions: existing ? [admission] : [],
            actions: [
              {
                state: existing ? 'running' : 'queued',
                action: implementationAction('owner', 1),
              },
              ...(finalStatus
                ? []
                : [
                    {
                      state: 'queued',
                      action: {
                        kind: 'rebase',
                        id: 'unrelated',
                        reason: 'Move an unrelated PR',
                        dependsOn: [],
                        topic: { kind: 'pr', pr: 41, head: base },
                        destination: { kind: 'branch', branch: 'main' },
                      },
                    } as const,
                  ]),
              {
                state: 'queued',
                action: {
                  kind: 'rebase',
                  id: 'dependent',
                  reason: 'Move the newly published implementation',
                  dependsOn: ['owner'],
                  topic: { kind: 'action', id: 'owner' },
                  destination: { kind: 'branch', branch: 'main' },
                },
              },
            ],
          })
        )
      ).toBe(true);
      const ticking = factory.run((scheduler) => scheduler.tick(base));
      try {
        await Effect.runPromise(Deferred.await(ownerInFlight).pipe(Effect.timeout('2 seconds')));
        const owner = factory.statuses.get(1);
        if (owner?.kind !== 'job') throw new Error('Missing owning job');
        factory.statuses.set(1, {
          ...owner,
          publication: { pr: 42, url, commit: head },
        });
        await vi.waitFor(() => {
          expect(factory.snapshot().actions).toMatchObject([
            { action: { id: 'owner' }, state: 'published' },
            ...(finalStatus ? [] : [{ action: { id: 'unrelated' }, state: 'queued' }]),
            { action: { id: 'dependent' }, state: 'published', result: { pr: 42, head } },
          ]);
        });
      } finally {
        await Effect.runPromise(Deferred.succeed(receiptRead, undefined));
        await Effect.runPromise(Deferred.succeed(releaseStatus, undefined));
        await Effect.runPromise(Deferred.succeed(releaseRebase, undefined));
        await ticking;
      }
    } finally {
      await factory.runtime.dispose();
    }
  }
);

it.each([
  // Existing work can be observed through each of these scheduler paths.
  'a retained admission',
  'the final status sweep',
  'an older owner read',
] as const)(
  'advances the late publication chain while observing %s',
  capabilityTests,
  async (phase) => {
    const observingUnrelatedJob = Effect.runSync(Deferred.make<void>());
    const releaseObservation = Effect.runSync(Deferred.make<void>());
    const olderReadStarted = Effect.runSync(Deferred.make<void>());
    const releaseOlderRead = Effect.runSync(Deferred.make<void>());
    const olderReadReturning = Effect.runSync(Deferred.make<void>());
    const preparingConsumer = Effect.runSync(Deferred.make<void>());
    const releasePreparation = Effect.runSync(Deferred.make<void>());
    const head = 'b'.repeat(40);
    const rebasedHead = 'c'.repeat(40);
    const url = 'https://github.com/rafaeltab/wallpaperdb/pull/42';
    const retainedAdmission = phase === 'a retained admission';
    const olderOwner = phase === 'an older owner read';
    let comparison = { head, target: 'old-base' };
    const factory = fixture(
      undefined,
      {},
      {
        advance: ({ topic }) =>
          (olderOwner ? Deferred.await(olderReadStarted) : Effect.void).pipe(
            Effect.andThen(
              Effect.sync(() => {
                expect(topic).toEqual({ kind: 'pr', pr: 42, head });
                comparison = { head: rebasedHead, target: 'main' };
                return {
                  kind: 'published',
                  result: {
                    pr: 42,
                    url,
                    branch: 'factory/1',
                    head: rebasedHead,
                    previousHead: head,
                    previousTarget: 'old-base',
                    target: 'main',
                    onto: base,
                    previousChecks: [{ name: 'CI', state: 'passed' }],
                  },
                } as const;
              })
            )
          ),
      }
    );
    const implementations = [1, 2].map((number) => implementationAction(`work-${number}`, number));
    const admissions = implementations.map(({ issue, id }) => ({
      issue,
      actionId: retainedAdmission && issue === 2 ? undefined : id,
      base,
      context: '',
      includeCodeFromIssues: [],
    }));
    try {
      for (const admission of admissions) {
        factory.statuses.set(admission.issue, {
          kind: 'job',
          intent: {
            ...admission,
            id: String(admission.issue),
            branch: `factory/${admission.issue}`,
            expectedStage: 'implementation',
            issueUrl: issue(admission.issue).url,
            createdAt: 0,
          },
          elapsedMs: 0,
          execution: {
            kind: 'unverified',
            threadId: `thread-${admission.issue}`,
            status: 'running',
          },
        });
      }
      factory.setIssues([
        {
          ...issue(3),
          blockers: [1],
          prerequisite: {
            base: rebasedHead,
            prBase: 'factory/1',
            evidence: 'Prior passing CI',
          },
        },
      ]);
      factory.setAvailableCode([{ issue: 1, pr: 42, commit: rebasedHead }], 42);
      factory.setObservedBase({ open: true, head: rebasedHead });
      const state = factory.snapshot();
      expect(
        await Effect.runPromise(
          factory.store.save({
            ...state,
            revision: state.revision + 1,
            concurrency: 4,
            allowance: 4,
            admissions,
            actions: [
              ...implementations
                .filter((action) => !retainedAdmission || action.issue === 1)
                .map((action) => ({ state: 'running' as const, action })),
              {
                state: 'queued',
                action: {
                  kind: 'rebase',
                  id: 'rebase',
                  reason: 'Move the newly published implementation',
                  dependsOn: ['work-1'],
                  topic: { kind: 'action', id: 'work-1' },
                  destination: { kind: 'branch', branch: 'main' },
                },
              },
              {
                state: 'queued',
                action: {
                  ...implementationAction('consumer', 3, ['rebase']),
                  base: { kind: 'pr', issue: 1, pr: 42, head: rebasedHead },
                },
              },
            ],
          })
        )
      ).toBe(true);
      const saveReceipt = () => {
        const owner = factory.statuses.get(1);
        if (owner?.kind !== 'job') throw new Error('Missing owning job');
        const published: Status = {
          ...owner,
          publication: { pr: 42, url, commit: head },
          delivery: {
            stage: 'ci',
            activity: 'waiting-for-ci',
            active: true,
            commit: comparison.head,
            ready: false,
            landed: false,
            pr: {
              kind: 'found',
              url,
              commit: comparison.head,
              base: comparison.target,
              ready: false,
              landed: false,
            },
          },
        };
        factory.statuses.set(1, published);
        return published;
      };
      const hold = Deferred.succeed(observingUnrelatedJob, undefined).pipe(
        Effect.andThen(Deferred.await(releaseObservation))
      );
      if (olderOwner) {
        saveReceipt();
        let captured = false;
        factory.captureStatusBeforeGate((number) => {
          if (number !== 1 || captured) return false;
          captured = true;
          return true;
        });
        factory.gateInspection((number) =>
          number === 3
            ? Deferred.succeed(preparingConsumer, undefined).pipe(
                Effect.andThen(Deferred.await(releasePreparation))
              )
            : Effect.void
        );
      }
      const reads = new Map<number, number>();
      factory.gateStatus((number) =>
        Effect.gen(function* () {
          const count = (reads.get(number) ?? 0) + 1;
          reads.set(number, count);
          if (olderOwner && count === 1) {
            if (number === 1) {
              yield* Deferred.succeed(olderReadStarted, undefined);
              yield* Deferred.await(releaseOlderRead);
              yield* Deferred.succeed(olderReadReturning, undefined);
            } else if (number === 2) yield* hold;
            return;
          }
          if (number === 1 && comparison.head === rebasedHead) {
            saveReceipt();
            return;
          }
          if (count !== 2) return;
          if (number === 1 && !retainedAdmission) saveReceipt();
          if (number === 2) {
            if (retainedAdmission) saveReceipt();
            yield* hold;
          }
        })
      );
      const ticking = factory.run((scheduler) => scheduler.tick(base));
      try {
        await Effect.runPromise(
          Deferred.await(observingUnrelatedJob).pipe(Effect.timeout('2 seconds'))
        );
        if (olderOwner) {
          await Effect.runPromise(
            Deferred.await(preparingConsumer).pipe(Effect.timeout('2 seconds'))
          );
          await Effect.runPromise(Deferred.succeed(releaseOlderRead, undefined));
          await Effect.runPromise(
            Deferred.await(olderReadReturning).pipe(Effect.timeout('2 seconds'))
          );
          await Effect.runPromise(Deferred.succeed(releasePreparation, undefined));
        }
        await vi.waitFor(() => {
          expect(factory.snapshot().actions).toMatchObject([
            { action: { id: 'work-1' }, state: 'published' },
            ...(retainedAdmission ? [] : [{ action: { id: 'work-2' }, state: 'running' }]),
            { action: { id: 'rebase' }, state: 'published', result: { pr: 42, head: rebasedHead } },
            { action: { id: 'consumer' }, state: 'running' },
          ]);
          expect(factory.launches).toEqual([3]);
          expect(factory.statuses.get(3)).toMatchObject({ intent: { base: rebasedHead } });
        });
      } finally {
        await Effect.runPromise(Deferred.succeed(olderReadStarted, undefined));
        await Effect.runPromise(Deferred.succeed(releaseOlderRead, undefined));
        await Effect.runPromise(Deferred.succeed(releasePreparation, undefined));
        await Effect.runPromise(Deferred.succeed(releaseObservation, undefined));
        const result = await ticking;
        expect(result.jobs).toHaveLength(result.state.admissions.length);
      }
    } finally {
      await factory.runtime.dispose();
    }
  }
);

it(
  'retains the publication order of reverse-listed retarget actions',
  capabilityTests,
  async () => {
    const url = 'https://github.com/rafaeltab/wallpaperdb/pull/42';
    let target = 'main';
    const checks: ('failed' | 'pending' | 'passed')[] = ['failed', 'pending', 'passed'];
    const factory = fixture(
      undefined,
      {},
      {
        advance: ({ topic, destination }) =>
          Effect.sync(() => {
            expect(topic).toEqual({ kind: 'pr', pr: 42, head: base });
            if (destination.kind !== 'branch') throw new Error('Expected branch destination');
            const previousTarget = target;
            target = destination.branch;
            const state = checks.shift();
            if (!state) throw new Error('Unexpected retarget');
            return {
              kind: 'published',
              result: {
                pr: 42,
                url,
                branch: 'topic',
                head: base,
                previousHead: base,
                previousTarget,
                target,
                onto: base,
                previousChecks: [{ name: 'CI', state }],
              },
            } as const;
          }),
      }
    );
    factory.setAvailableCode([{ issue: 4, pr: 42, commit: base }], 42);
    factory.proposeActions([
      {
        kind: 'rebase',
        id: 'third',
        reason: 'Return to the requested target',
        dependsOn: ['second'],
        topic: { kind: 'action', id: 'second' },
        destination: { kind: 'branch', branch: 'alternate' },
      },
      {
        kind: 'rebase',
        id: 'second',
        reason: 'Return to main for the comparison',
        dependsOn: ['first'],
        topic: { kind: 'action', id: 'first' },
        destination: { kind: 'branch', branch: 'main' },
      },
      {
        kind: 'rebase',
        id: 'first',
        reason: 'Move the existing PR onto the requested target',
        dependsOn: [],
        topic: { kind: 'pr', pr: 42, head: base },
        destination: { kind: 'branch', branch: 'alternate' },
      },
    ]);
    try {
      const result = await factory.run((scheduler) => scheduler.tick(base));
      const history = publishedRebases(result.state.actions ?? []);
      expect(history).toHaveLength(3);
      expect(
        rebaseLineage(history, { pr: 42, branch: 'topic', head: base, target: 'alternate' })
      ).toEqual([...history].reverse());
      expect(history.map((publication) => publication.previousChecks[0]?.state)).toEqual([
        'failed',
        'pending',
        'passed',
      ]);
    } finally {
      await factory.runtime.dispose();
    }
  }
);

it(
  'preserves a current recovery claim after receipt capacity has been observed',
  capabilityTests,
  async () => {
    const capacityRead = Effect.runSync(Deferred.make<void>());
    const statusHeld = Effect.runSync(Deferred.make<void>());
    const releaseStatus = Effect.runSync(Deferred.make<void>());
    const factory = fixture(undefined, {}, { advance: () => Effect.succeed({ kind: 'pending' }) });
    try {
      const admission = {
        issue: 1,
        actionId: 'owner',
        base,
        context: '',
        includeCodeFromIssues: [],
      };
      factory.statuses.set(1, {
        kind: 'job',
        intent: {
          ...admission,
          id: '1',
          branch: 'factory/1',
          issueUrl: issue(1).url,
          expectedStage: 'implementation',
          createdAt: 0,
        },
        elapsedMs: 0,
        execution: { kind: 'unverified', threadId: 'thread-1', status: 'running' },
      });
      const state = factory.snapshot();
      expect(
        await Effect.runPromise(
          factory.store.save({
            ...state,
            revision: state.revision + 1,
            concurrency: 2,
            allowance: 2,
            admissions: [admission],
            recovering: [42],
            actions: [
              { state: 'running', action: implementationAction('owner', 1) },
              {
                state: 'queued',
                action: {
                  kind: 'rebase',
                  id: 'rebase',
                  reason: 'Move the newly published implementation',
                  dependsOn: ['owner'],
                  topic: { kind: 'action', id: 'owner' },
                  destination: { kind: 'branch', branch: 'main' },
                },
              },
            ],
          })
        )
      ).toBe(true);
      const recovery = {
        issue: 42,
        pr: 'https://github.com/rafaeltab/wallpaperdb/pull/42',
        active: true,
        progress: 'Running',
      };
      factory.setRecoveries([recovery]);
      let statusReads = 0;
      factory.gateStatus(() =>
        Effect.suspend(() =>
          ++statusReads === 2
            ? Deferred.succeed(statusHeld, undefined).pipe(
                Effect.andThen(Deferred.await(releaseStatus))
              )
            : Effect.void
        )
      );
      let recoveryReads = 0;
      factory.gateRecoveries(
        Effect.suspend(() =>
          ++recoveryReads === 2
            ? Deferred.succeed(capacityRead, undefined).pipe(Effect.asVoid)
            : Effect.void
        )
      );
      const ticking = factory.run((scheduler) => scheduler.tick(base));
      try {
        await Effect.runPromise(
          Effect.all([Deferred.await(capacityRead), Deferred.await(statusHeld)], {
            concurrency: 'unbounded',
          }).pipe(Effect.timeout('2 seconds'))
        );
        factory.setRecoveries([{ ...recovery, active: false, progress: 'Waiting to start' }]);
        expect(await factory.run((scheduler) => scheduler.authorizeRecovery(42))).toBe(true);
        expect(factory.snapshot().recovering).toEqual([42]);
      } finally {
        await Effect.runPromise(Deferred.succeed(releaseStatus, undefined));
        await ticking;
      }
      expect(factory.snapshot().recovering).toEqual([42]);
    } finally {
      await factory.runtime.dispose();
    }
  }
);

const rewrittenBase = 'c'.repeat(40);
const managedBranch = 'factory/previous-pr';

it.each([
  { head: base, branch: managedBranch, release: true, concurrentPause: false },
  { head: rewrittenBase, branch: managedBranch, release: true, concurrentPause: false },
  { head: rewrittenBase, branch: managedBranch, release: true, concurrentPause: true },
  { head: base, branch: 'different-branch', release: false, concurrentPause: false },
  { head: rewrittenBase, branch: 'different-branch', release: false, concurrentPause: false },
  { head: 'd'.repeat(40), branch: managedBranch, release: false, concurrentPause: false },
])(
  'reconciles $branch at $head (competing pause: $concurrentPause)',
  capabilityTests,
  async (scenario) => {
    const { head, branch, release, concurrentPause } = scenario;
    const factory = fixture();
    try {
      factory.setIssues([]);
      factory.rejectStart(1);
      const admission = { issue: 1, base: head, prBase: branch, context: '' };
      const state = factory.snapshot();
      expect(
        await Effect.runPromise(
          factory.store.save({
            ...state,
            revision: state.revision + 1,
            paused: false,
            concurrency: 1,
            allowance: 1,
            admissions: [admission],
            actions: [
              {
                state: 'published',
                action: {
                  id: 'previous-rebase',
                  kind: 'rebase',
                  reason: 'Move the prerequisite onto main',
                  dependsOn: [],
                  topic: { kind: 'pr', pr: 43, head: base },
                  destination: { kind: 'branch', branch: 'main' },
                },
                result: {
                  kind: 'published-pr',
                  pr: 43,
                  url: 'https://github.com/rafaeltab/wallpaperdb/pull/43',
                  head: rewrittenBase,
                  rebase: {
                    branch: managedBranch,
                    previousHead: base,
                    previousTarget: 'old-base',
                    target: 'main',
                    onto: 'b'.repeat(40),
                    previousChecks: [],
                  },
                },
              },
            ],
          })
        )
      ).toBe(true);
      const publication = factory.snapshot().actions?.[0];
      let paused = false;
      if (concurrentPause) {
        factory.beforeSave((next) =>
          Effect.gen(function* () {
            if (paused || next.admissions.some(({ issue }) => issue === 1)) return;
            paused = true;
            const current = factory.snapshot();
            expect(
              yield* factory.store
                .save({ ...current, revision: current.revision + 1, paused: true })
                .pipe(Effect.orDie)
            ).toBe(true);
          })
        );
      }
      const result = await factory.run((scheduler) => scheduler.tick(base));
      expect(result.state.admissions).toEqual(release ? [] : [admission]);
      expect(result.state.paused).toBe(concurrentPause);
      expect(result.state.actions?.[0]).toEqual(publication);
      expect(factory.launches).toEqual([]);
    } finally {
      await factory.runtime.dispose();
    }
  }
);

it.each([
  { kind: 'an explicit action', lateFailure: false, rejectedStart: false, optional: false },
  { kind: 'a retained selection', lateFailure: false, rejectedStart: false, optional: false },
  { kind: 'a retained selection', lateFailure: true, rejectedStart: false, optional: false },
  { kind: 'a retained selection', lateFailure: true, rejectedStart: false, optional: true },
  { kind: 'a retained selection', lateFailure: false, rejectedStart: true, optional: false },
  { kind: 'a manual start', lateFailure: false, rejectedStart: false, optional: false },
  { kind: 'a manual start', lateFailure: true, rejectedStart: false, optional: false },
])(
  'checks $kind on a rebased stack (late CI failure: $lateFailure, optional tip: $optional, rejected start: $rejectedStart)',
  capabilityTests,
  async ({ kind, lateFailure, rejectedStart, optional }) => {
    const lower = 'b'.repeat(40);
    const tip = 'c'.repeat(40);
    const factory = fixture(
      undefined,
      {},
      {
        advance: ({ topic, destination }) =>
          Effect.succeed({
            kind: 'published',
            result: {
              pr: topic.pr,
              url: `https://github.com/rafaeltab/wallpaperdb/pull/${topic.pr}`,
              head: topic.pr === 42 ? lower : tip,
              branch: topic.pr === 42 ? 'factory/3' : 'factory/4',
              previousHead: topic.head,
              previousTarget: 'old-base',
              target: destination.kind === 'branch' ? destination.branch : 'factory/3',
              onto: destination.kind === 'branch' ? base : destination.head,
              previousChecks: [],
            },
          }),
      }
    );
    const prs = [
      { issue: 3, pr: 42, commit: lower },
      { issue: 4, pr: 43, commit: tip },
    ];
    const tick = () => factory.run((scheduler) => scheduler.tick(base));
    try {
      await factory.run((scheduler) =>
        scheduler.configure({
          revision: -1,
          concurrency: 3,
          allowance: 3,
          paused: false,
        })
      );
      factory.proposeActions([
        implementationAction('implementation-three', 3),
        implementationAction('implementation-four', 4),
      ]);
      await tick();
      for (const { issue, pr } of prs) {
        const job = factory.statuses.get(issue);
        if (job?.kind !== 'job') throw new Error('Missing owning job');
        factory.statuses.set(issue, {
          ...job,
          publication: {
            pr,
            url: `https://github.com/rafaeltab/wallpaperdb/pull/${pr}`,
            commit: base,
          },
        });
      }
      factory.setAvailableCode(
        prs.map((pr) => ({ ...pr, commit: base })),
        43
      );
      factory.proposeActions([
        {
          id: 'rebase-three',
          kind: 'rebase',
          reason: 'Move the lower PR',
          dependsOn: [],
          topic: { kind: 'pr', pr: 42, head: base },
          destination: { kind: 'branch', branch: 'main' },
        },
        {
          id: 'rebase-four',
          kind: 'rebase',
          reason: 'Move the tip to the lower PR',
          dependsOn: ['rebase-three'],
          topic: { kind: 'pr', pr: 43, head: base },
          destination: { kind: 'action', id: 'rebase-three' },
        },
      ]);
      await tick();
      expect(
        factory
          .snapshot()
          .actions?.filter(({ state, action }) => state === 'published' && action.kind === 'rebase')
      ).toHaveLength(2);
      for (const { issue, commit } of prs) {
        const job = factory.statuses.get(issue);
        if (job?.kind !== 'job' || !job.publication) throw new Error('Missing published job');
        factory.statuses.set(issue, {
          ...job,
          delivery: {
            stage: 'ci',
            activity: 'waiting-for-ci',
            active: true,
            commit,
            ready: false,
            landed: false,
            pr: {
              kind: 'found',
              url: job.publication.url,
              commit,
              ready: false,
              landed: false,
              base: issue === 3 ? 'main' : 'factory/3',
            },
          },
        });
      }
      factory.setAvailableCode(prs, 43);
      factory.setIssues([
        {
          ...issue(1),
          blockers: optional ? [3] : [3, 4],
          prerequisite: { base: tip, prBase: 'factory/4', evidence: 'Eligible CI' },
        },
        issue(3),
        issue(4),
      ]);
      if (kind === 'an explicit action') {
        factory.proposeActions([
          {
            ...implementationAction('implementation-one', 1),
            base: { kind: 'pr', issue: 4, pr: 43, head: tip, includes: [3] },
          },
        ]);
      } else if (kind === 'a retained selection') {
        const state = factory.snapshot();
        expect(
          await Effect.runPromise(
            factory.store.save({
              ...state,
              revision: state.revision + 1,
              cycle: {
                requestId: 'retained-eligible-comparison',
                startedAt: 0,
                concurrency: state.concurrency,
                allowance: state.allowance,
                selected: [
                  { issue: 1, reason: 'Use the verified stack', includeCodeFromIssues: [4, 3] },
                ],
                bases: [{ issue: 1, base }],
              },
            })
          )
        ).toBe(true);
      }
      if (lateFailure) {
        let inspected = false;
        factory.gateInspection((number) =>
          Effect.sync(() => {
            if (number === 1) inspected = true;
          })
        );
        factory.gateStatus((number) =>
          Effect.sync(() => {
            if (number !== 4 || !inspected) return;
            const job = factory.statuses.get(number);
            if (job?.kind !== 'job' || job.delivery?.pr?.kind !== 'found')
              throw new Error('Missing published comparison');
            factory.statuses.set(number, {
              ...job,
              delivery: {
                ...job.delivery,
                pr: { ...job.delivery.pr, ci: { failed: true, progress: 'CI failed' } },
              },
            });
          })
        );
      }
      if (rejectedStart) factory.rejectStart(1);
      const manual = kind === 'a manual start';
      if (manual) {
        const started = await factory.run((scheduler) =>
          scheduler.start({ issue: 1, base, context: '' })
        );
        expect(started.kind).toBe(lateFailure ? 'rejected' : 'job');
      }
      const result = await (manual ? factory.run((scheduler) => scheduler.status()) : tick());
      if (lateFailure || rejectedStart) {
        expect(result.state.admissions.map(({ issue }) => issue).sort((a, b) => a - b)).toEqual([
          3, 4,
        ]);
        if (!manual)
          expect(result.state.cycle?.selected).toEqual([
            { issue: 1, reason: 'Use the verified stack', includeCodeFromIssues: [4, 3] },
          ]);
        return;
      }
      expect(result.state.admissions).toContainEqual(
        expect.objectContaining({
          issue: 1,
          base: tip,
          ...(kind === 'an explicit action' ? { basePullRequest: 43 } : {}),
          ...(manual ? {} : { includeCodeFromIssues: [4, 3] }),
        })
      );
    } finally {
      await factory.runtime.dispose();
    }
  }
);

it(
  'reports applicable CI and actual successes separately when checking a managed repair',
  capabilityTests,
  async () => {
    const head = 'a'.repeat(40);
    const onto = 'b'.repeat(40);
    const name = 'Optional audit';
    const required = ['Build, Lint, and Test', 'E2E Tests', 'Container E2E Tests'];
    const comparison = {
      pr: 591,
      url: 'https://github.com/rafaeltab/wallpaperdb/pull/591',
      head,
      branch: 'topic',
      target: 'main',
      previousTarget: 'old-base',
      previousHead: 'c'.repeat(40),
      onto,
      previousChecks: [],
    };
    const observe = (
      state: CheckEvidence['state'],
      ignored: readonly string[] = [],
      e2eFailed = false,
      target = comparison.target
    ) =>
      Effect.runPromise(
        ciRepairChecks(
          {
            observe: () =>
              Effect.succeed({
                ...comparison,
                target,
                targetHead: onto,
                open: true,
                sameRepository: true,
                checks: [
                  ...required.map((name) => ({
                    name,
                    state:
                      e2eFailed && name === 'E2E Tests' ? ('failed' as const) : ('passed' as const),
                  })),
                  { name, state },
                ],
                failingNames: [
                  ...(state === 'failed' ? [name] : []),
                  ...(e2eFailed ? ['E2E Tests'] : []),
                ],
              }),
          },
          {
            remoteHead: () => Effect.succeed(head),
            boundary: () => Effect.die('The head has not advanced'),
          },
          Effect.succeed(ignored)
        ).observe(comparison, true)
      );

    expect(await observe('failed')).toMatchObject({ kind: 'failed', head, checks: [name] });
    expect(await observe('pending')).toMatchObject({ kind: 'pending', comparisonOpen: true });
    expect(await observe('failed', [name])).toMatchObject({
      kind: 'passing',
      head,
      checks: required,
      ignored: [name],
      rawFailure: { head, checks: [name] },
    });
    expect(await observe('failed', [name], true)).toMatchObject({
      kind: 'failed',
      head,
      checks: ['E2E Tests'],
      rawFailure: { head, checks: [name, 'E2E Tests'] },
    });
    expect(await observe('failed', [name], true, 'old-base')).toMatchObject({
      kind: 'superseded',
      live: { head, target: 'old-base' },
      rawFailure: { head, checks: [name, 'E2E Tests'] },
    });
    expect(await observe('skipped')).toMatchObject({ kind: 'passing', head, checks: required });
    expect(await observe('passed')).toMatchObject({
      kind: 'passing',
      head,
      checks: [...required, name],
    });
  }
);

it.each([true, false])(
  'retains only an uncertain implementation slot when its PR needs repair (deferred=%s)',
  capabilityTests,
  async (launchDeferred) => {
    const head = 'c'.repeat(40);
    const target = 'main';
    const url = 'https://github.com/rafaeltab/wallpaperdb/pull/42';
    const checks = ['E2E Tests'];
    let failed = false;
    let repairLaunches = 0;
    const f = fixture(undefined, {}, undefined, {
      observe: () =>
        Effect.sync(() =>
          failed
            ? { kind: 'failed' as const, head, checks }
            : { kind: 'pending' as const, comparisonOpen: true }
        ),
      run: (_action, _comparison, { allowLaunch }) =>
        Effect.sync(() => {
          if (allowLaunch) repairLaunches++;
          return 'pending' as const;
        }),
    });
    try {
      const source = {
        state: 'published' as const,
        publishedRevision: 0,
        action: {
          id: 'moved',
          kind: 'rebase' as const,
          reason: 'Moved base',
          dependsOn: [],
          topic: { kind: 'pr' as const, pr: 42, head: base },
          destination: { kind: 'branch' as const, branch: target },
        },
        result: {
          kind: 'published-pr' as const,
          pr: 42,
          url,
          head,
          rebase: {
            branch: 'topic',
            target,
            previousTarget: 'old-base',
            previousHead: base,
            onto: base,
            previousChecks: [],
          },
        },
      };
      const action: ImplementationAction = {
        ...implementationAction('consumer', 2, ['moved']),
        base: { kind: 'action', id: 'moved', issue: 1 },
      };
      expect(
        await f.runtime.runPromise(
          f.store.save({
            ...f.snapshot(),
            revision: 0,
            concurrency: 1,
            paused: false,
            actions: [source, { action, state: 'queued' }],
          })
        )
      ).toBe(true);
      f.setAvailableCode([{ issue: 1, pr: 42, commit: head }], 42);
      f.setObservedBase({ open: true, head });
      f.setIssues([
        issue(1),
        {
          ...issue(2),
          blockers: [1],
          prerequisite: { base: head, prBase: 'topic', evidence: 'Previous usable CI' },
        },
      ]);
      f.proposeActions([]);
      f.occupyStart(2, launchDeferred);
      f.gateLaunch(() =>
        Effect.gen(function* () {
          if (failed) return;
          failed = true;
          f.setIssues([issue(1), { ...issue(2), blockers: [1], blockersReady: false }]);
          yield* retainCiFailure(f.store, { pr: 42, url, head, branch: 'topic', target, checks });
        })
      );
      await f.run((scheduler) => scheduler.tick(base));
      expect(failed).toBe(true);
      expect(f.launches).toEqual([]);
      expect(f.snapshot().admissions).toHaveLength(launchDeferred ? 0 : 1);
      expect(f.snapshot().actions?.find(({ action }) => action.id === 'consumer')?.state).toBe(
        launchDeferred ? 'queued' : 'running'
      );
      expect(f.snapshot().actions?.find(({ action }) => action.kind === 'ci-repair')?.state).toBe(
        launchDeferred ? 'running' : 'queued'
      );
      expect(repairLaunches).toBe(launchDeferred ? 1 : 0);
    } finally {
      await f.runtime.dispose();
    }
  }
);

it.each(['superseded direct pin', 'unauthorized action reference'] as const)(
  'releases the deferred journal before replanning a PR-based implementation (%s)',
  capabilityTests,
  async (reason) => {
    const f = fixture();
    const oldHead = 'c'.repeat(40);
    const repaired = 'd'.repeat(40);
    const direct = reason === 'superseded direct pin';
    const source: ActionRecord = {
      state: 'published',
      action: {
        id: 'moved',
        kind: 'rebase',
        reason: 'Moved base',
        dependsOn: [],
        topic: { kind: 'pr', pr: 42, head: base },
        destination: { kind: 'branch', branch: 'main' },
      },
      result: {
        kind: 'published-pr',
        pr: 42,
        url: 'https://github.com/rafaeltab/wallpaperdb/pull/42',
        head: oldHead,
        rebase: {
          branch: 'topic',
          target: 'main',
          previousTarget: 'old-base',
          previousHead: base,
          onto: base,
          previousChecks: [],
        },
      },
    };
    const original: ImplementationAction = {
      ...implementationAction('before-repair', 2, direct ? [] : ['moved']),
      base: direct
        ? { kind: 'pr', issue: 1, pr: 42, head: oldHead }
        : { kind: 'action', id: 'moved', issue: 1 },
    };
    const intent: Intent = {
      id: 'unclaimed-before-repair',
      issue: 2,
      actionId: original.id,
      generation: 1,
      base: oldHead,
      basePullRequest: 42,
      prBase: 'topic',
      context: 'Retained implementation context',
      issueUrl: issue(2).url,
      branch: 'old-attempt',
      createdAt: 0,
      expectedStage: 'implementation',
    };
    try {
      const state = f.snapshot();
      expect(
        await f.runtime.runPromise(
          f.store.save({
            ...state,
            revision: 0,
            concurrency: 1,
            allowance: 1,
            released: [{ jobId: 'earlier-attempt', admission: { issue: 2, base, context: '' } }],
            actions: [source, { state: 'queued', action: original }],
          })
        )
      ).toBe(true);
      f.retainUnclaimedIntent(intent);
      const consumer = {
        ...issue(2),
        blockers: [1],
        prerequisite: { base: repaired, prBase: 'topic', evidence: 'Fresh passing CI' },
      };
      f.setIssues([issue(1), direct ? consumer : { ...consumer, labels: [] }]);
      f.setAvailableCode([{ issue: 1, pr: 42, commit: repaired }], 42);
      f.setObservedBase({ open: true, head: repaired });
      f.proposeActions([]);
      await f.run((scheduler) => scheduler.tick(base));
      expect(f.snapshot().actions?.find(({ action }) => action.id === original.id)?.state).toBe(
        'failed'
      );
      expect(f.snapshot().released?.at(-1)).toMatchObject({
        jobId: intent.id,
        admission: { actionId: original.id, issue: 2, generation: 1, base: oldHead },
      });
      expect(f.launches).toEqual([]);

      f.proposeActions([
        {
          ...original,
          id: 'pinned-after-repair',
          base: { kind: 'pr', issue: 1, pr: 42, head: repaired },
        },
      ]);
      f.setIssues([
        issue(1),
        {
          ...consumer,
          comments: [{ author: 'rafaeltab', body: 'Repair published on the new head.' }],
        },
      ]);
      await f.run((scheduler) => scheduler.tick(base));
      expect(f.snapshot().admissions).toMatchObject([
        { issue: 2, actionId: 'pinned-after-repair', generation: 2, base: repaired },
      ]);
      expect(f.launches).toEqual([2]);
    } finally {
      await f.runtime.dispose();
    }
  }
);

it(
  'retains a Factory repair and admits its dependent on the verified passing published head after restart',
  capabilityTests,
  async () => {
    const failed = 'c'.repeat(40);
    const repaired = 'd'.repeat(40);
    const url = 'https://github.com/rafaeltab/wallpaperdb/pull/42';
    let observation: Effect.Success<ReturnType<CiRepair['observe']>> = {
      kind: 'failed',
      head: failed,
      checks: ['E2E Tests'],
    };
    const repairs = new Set<string>();
    const rebases: string[] = [];
    const f = fixture(
      undefined,
      {},
      {
        advance: ({ topic }) =>
          Effect.sync(() => {
            rebases.push(topic.head);
            return { kind: 'pending' } as const;
          }),
      },
      {
        observe: () => Effect.sync(() => observation),
        run: ({ id }) =>
          Effect.sync(() => {
            repairs.add(id);
            return observation.kind === 'pending' ? 'parked' : 'pending';
          }),
      }
    );
    const tick = () => f.run((scheduler) => scheduler.tick(base));
    try {
      await f.run((scheduler) =>
        scheduler.configure({
          revision: -1,
          concurrency: 2,
          allowance: 2,
          paused: false,
        })
      );
      const current = f.snapshot();
      await f.runtime.runPromise(
        f.store.save({
          ...current,
          revision: current.revision + 1,
          actions: [
            {
              state: 'published',
              action: {
                id: 'moved',
                kind: 'rebase',
                reason: 'Move topic',
                dependsOn: [],
                topic: { kind: 'pr', pr: 42, head: base },
                destination: { kind: 'branch', branch: 'main' },
              },
              result: {
                kind: 'published-pr',
                pr: 42,
                url,
                head: failed,
                rebase: {
                  branch: 'topic',
                  target: 'main',
                  previousTarget: 'old-base',
                  previousHead: base,
                  onto: base,
                  previousChecks: [],
                },
              },
            },
          ],
        })
      );
      f.setPublicationSources([{ issue: 1, pr: 42 }]);
      f.setIssues([issue(1)]);
      f.proposeActions([]);
      await tick();
      const repair = () => f.snapshot().actions?.find(({ action }) => action.kind === 'ci-repair');
      const id = repair()?.action.id;
      if (!id) throw new Error('Missing Factory CI repair');
      expect(repair()?.state).toBe('running');
      expect([...repairs]).toEqual([id]);
      expect(f.snapshot().admissions).toEqual([]);

      const dependent: ImplementationAction = {
        ...implementationAction('dependent', 2, [id]),
        base: { kind: 'action', id, issue: 1 },
      };
      f.setIssues([issue(1), { ...issue(2), blockers: [1], blockersReady: false }]);
      const advance: ProposedAction = {
        id: 'existing-pr-rebase',
        kind: 'rebase',
        reason: 'Move the existing PR while CI is failing',
        dependsOn: ['moved'],
        topic: { kind: 'action', id: 'moved' },
        destination: { kind: 'branch', branch: 'another-base' },
      };
      f.proposeActions([dependent, advance]);
      expect(
        await f.runtime.runPromise(Effect.flatMap(Plan, (plan) => plan.preview()))
      ).toMatchObject({ additions: [dependent, advance] });
      await tick();
      expect(f.snapshot().actions?.find(({ action }) => action.id === 'dependent')?.state).toBe(
        'queued'
      );
      expect(f.launches).toEqual([]);
      expect(rebases).toContain(failed);

      await f.reopen();
      f.proposeActions([]);
      observation = { kind: 'pending' };
      await tick();
      expect(repair()?.state).toBe('queued');
      expect(f.launches).toEqual([]);

      // A settings change can make the original comparison usable again while
      // the repair still waits for a new passing result on its own dependency.
      f.setIssues([
        issue(1),
        { ...issue(2), blockers: [1], blockersReady: false },
        {
          ...issue(3),
          blockers: [1],
          prerequisite: { base: failed, prBase: 'topic', evidence: 'Reusable passing CI' },
        },
      ]);
      f.setAvailableCode([{ issue: 1, pr: 42, commit: failed }], 42);
      f.setObservedBase({ open: true, head: failed });
      f.proposeActions([
        {
          ...implementationAction('previous-pass', 3, ['moved']),
          base: { kind: 'action', id: 'moved', issue: 1 },
        },
      ]);
      await tick();
      expect(repair()?.state).toBe('queued');
      expect(f.launches).toEqual([3]);

      observation = { kind: 'passing', head: repaired, checks: ['E2E Tests'] };
      f.setObservedBase({ open: true, head: repaired });
      f.setAvailableCode([{ issue: 1, pr: 42, commit: repaired }], 42);
      f.setIssues([
        issue(1),
        {
          ...issue(2),
          blockers: [1],
          prerequisite: { base: repaired, prBase: 'topic', evidence: 'Passing current CI' },
        },
      ]);
      await tick();
      expect(repair()).toMatchObject({
        state: 'published',
        action: { id },
        result: { pr: 42, head: repaired },
      });
      expect(ciFailureEvidence(f.snapshot().actions ?? [])).toContainEqual(
        expect.objectContaining({
          pr: 42,
          head: failed,
          checks: ['E2E Tests'],
        })
      );
      await tick();
      expect(f.snapshot().admissions).toMatchObject([
        { issue: 3, base: failed },
        { issue: 2, base: repaired },
      ]);

      await f.reopen();
      expect(repair()).toMatchObject({ state: 'published', result: { head: repaired } });
      expect([...repairs]).toEqual([id]);
    } finally {
      await f.runtime.dispose();
    }
  }
);

const repairSource = (
  head: string,
  id: string,
  previousTarget: string,
  target: string,
  previousHead: string,
  revision: number
): Extract<ActionRecord, { state: 'published' }> => ({
  state: 'published',
  publishedRevision: revision,
  action: {
    id,
    kind: 'rebase',
    reason: 'Move topic',
    dependsOn: [],
    topic: { kind: 'pr', pr: 42, head: previousHead },
    destination: { kind: 'branch', branch: target },
  },
  result: {
    kind: 'published-pr',
    pr: 42,
    url: 'https://github.com/rafaeltab/wallpaperdb/pull/42',
    head,
    rebase: {
      branch: 'topic',
      target,
      previousTarget,
      previousHead,
      onto: base,
      previousChecks: [],
    },
  },
});

it.each([
  { name: 'exact publication', pr: 42, head: 'c'.repeat(40), matches: true },
  { name: 'different head', pr: 42, head: base, matches: false },
  { name: 'different PR', pr: 43, head: 'c'.repeat(40), matches: false },
])(
  'checks retained rebase evidence without implementation candidates: $name',
  capabilityTests,
  async ({ pr, head, matches }) => {
    const factory = fixture();
    factory.setIssues([]);
    try {
      const current = factory.snapshot();
      expect(
        await factory.runtime.runPromise(
          factory.store.save({
            ...current,
            revision: current.revision + 1,
            paused: false,
            actions: [
              repairSource('c'.repeat(40), 'retained-publication', 'old-base', 'main', base, 0),
            ],
          })
        )
      ).toBe(true);
      const move = {
        id: 'later-rebase',
        kind: 'rebase',
        reason: 'Move the published topic to the release branch',
        dependsOn: [],
        topic: { kind: 'pr', pr, head },
        destination: { kind: 'branch', branch: 'release' },
      } satisfies ProposedAction;
      factory.proposeActions([move]);
      const preview = await factory.runtime.runPromise(
        Effect.flatMap(Plan, (plan) => plan.preview())
      );
      expect(preview.input.maximumSelections).toBe(0);
      expect(preview.selected).toEqual([]);
      expect(preview.additions).toEqual(matches ? [move] : []);
      expect(preview.rejected).toEqual(
        matches ? [] : [{ issue: 0, reason: 'Unknown or invalid rebase input' }]
      );
    } finally {
      await factory.runtime.dispose();
    }
  }
);

it.each([false, true])(
  'queues a distinct failure after the earlier worker stops (check absent: %s)',
  capabilityTests,
  async (absent) => {
    const head = 'c'.repeat(40);
    const checks = ['E2E Tests', 'Container E2E Tests'];
    type Observation = Effect.Success<ReturnType<CiRepair['observe']>>;
    let observation: Observation = { kind: 'failed', head, checks: [checks[0]] };
    let firstRepair: string | undefined;
    let firstWorkerStops = false;
    const f = fixture(undefined, {}, undefined, {
      observe: () => Effect.sync(() => observation),
      run: (repair) =>
        Effect.sync(() => {
          firstRepair ??= repair.id;
          if (repair.id === firstRepair && !firstWorkerStops) return 'pending';
          const attemptedChecks = repair.id === firstRepair ? [checks[0]] : [checks[1]];
          return { kind: 'stopped' as const, attemptedChecks };
        }),
    });
    const save = async (action: Parameters<typeof repairSource>) => {
      const current = f.snapshot();
      expect(
        await f.runtime.runPromise(
          f.store.save({
            ...current,
            revision: current.revision + 1,
            actions: [...(current.actions ?? []), repairSource(...action)],
          })
        )
      ).toBe(true);
    };
    const repairs = () =>
      f.snapshot().actions?.filter(({ action }) => action.kind === 'ci-repair') ?? [];
    const evidence = () => ciFailureEvidence(f.snapshot().actions ?? []);
    const tick = () => f.run((scheduler) => scheduler.tick(base));
    try {
      await f.run((scheduler) =>
        scheduler.configure({
          revision: -1,
          concurrency: 1,
          allowance: 1,
          paused: false,
        })
      );
      f.setIssues([]);
      f.proposeActions([]);
      await save([head, 'first', 'old-base', 'first-base', base, 1]);
      await tick();
      expect(repairs()).toMatchObject([{ state: 'running', failingChecks: [checks[0]] }]);
      // B becomes applicable just as A's worker goes idle. A's attempt never took B.
      firstWorkerStops = true;
      if (absent) {
        await f.runtime.runPromise(
          retainCiFailure(f.store, {
            pr: 42,
            url: 'https://github.com/rafaeltab/wallpaperdb/pull/42',
            branch: 'topic',
            target: 'first-base',
            head,
            checks: [checks[1]],
          })
        );
      } else {
        observation = { kind: 'failed', head, checks: [checks[1]] };
      }
      await tick();
      expect(repairs()).toMatchObject([
        {
          state: 'failed',
          failingChecks: checks,
          attemptedChecks: [checks[0]],
        },
        { state: 'queued', failingChecks: [checks[1]] },
      ]);
      observation = { kind: 'failed', head, checks: [checks[1]] };
      await tick();
      expect(repairs()).toMatchObject([
        { state: 'failed', failingChecks: checks, attemptedChecks: [checks[0]] },
        { state: 'failed', failingChecks: [checks[1]], attemptedChecks: [checks[1]] },
      ]);
      await tick();
      expect(repairs()).toHaveLength(2);

      observation = { kind: 'pending' };
      await save([
        head,
        'retargeted',
        'first-base',
        'second-base',
        head,
        f.snapshot().revision + 1,
      ]);
      await tick();
      expect(evidence()).toMatchObject([
        { pr: 42, head, checks },
        { pr: 42, head, checks: [checks[1]] },
      ]);
    } finally {
      await f.runtime.dispose();
    }
  }
);

it.each(['finished', 'parked', 'unsettled', 'restored', 'distinct', 'advanced'] as const)(
  'reconciles a superseded worker assignment (%s)',
  capabilityTests,
  async (scenario) => {
    const head = 'c'.repeat(40);
    const advanced = 'd'.repeat(40);
    const names = ['E2E Tests'];
    const audit = 'Optional audit';
    const launches = new Set<string>();
    let publishedHead = head;
    let target = 'base-a';
    let failures = names;
    let pending = false;
    let workerStopped = false;
    const repair = await Effect.runPromise(
      CiRepair.pipe(
        Effect.provide(
          CiRepairLive.pipe(
            Layer.provide(
              Layer.mergeAll(
                Layer.succeed(RebaseSource, {
                  boundary: () => Effect.succeed(head),
                  remoteHead: () => Effect.die('Unexpected remote head read'),
                  replay: () => Effect.die('Unexpected replay'),
                  retainResolution: () => Effect.die('Unexpected resolution'),
                  publish: () => Effect.die('Unexpected publication'),
                }),
                Layer.succeed(CiRepairChecks, {
                  observe: (comparison) =>
                    Effect.sync(() => {
                      if (comparison.target !== target)
                        return {
                          kind: 'superseded',
                          live: { branch: comparison.branch, target, head: publishedHead },
                          rawFailure: { head: publishedHead, checks: failures },
                        };
                      return pending
                        ? { kind: 'pending' }
                        : { kind: 'failed', head: publishedHead, checks: failures };
                    }),
                }),
                Layer.succeed(CiRepairWorker, {
                  run: (action, _, { allowLaunch }) =>
                    Effect.sync(() => {
                      if (launches.has(action.id))
                        return workerStopped
                          ? { kind: 'stopped', attemptedChecks: names }
                          : 'pending';
                      if (!allowLaunch) return 'parked';
                      launches.add(action.id);
                      return 'pending';
                    }),
                  ownsHead: (_, __, published) =>
                    Effect.succeed(published === advanced ? 'verified' : 'foreign'),
                  release: () => Effect.void,
                })
              )
            )
          )
        )
      )
    );
    const f = fixture(undefined, {}, undefined, repair);
    const tick = () => f.run((scheduler) => scheduler.tick(base));
    const publish = async (id: string, previous: string, target: string, previousHead: string) => {
      const state = f.snapshot();
      const revision = state.revision + 1;
      expect(
        await f.runtime.runPromise(
          f.store.save({
            ...state,
            revision,
            actions: [
              ...(state.actions ?? []),
              repairSource(publishedHead, id, previous, target, previousHead, revision),
            ],
          })
        )
      ).toBe(true);
    };
    try {
      await f.run((scheduler) =>
        scheduler.configure({ revision: -1, concurrency: 1, allowance: 1, paused: false })
      );
      f.setIssues([]);
      f.proposeActions([]);
      await publish('first', 'main', 'base-a', base);
      if (scenario === 'restored') {
        target = 'base-b';
        await publish('next', 'base-a', 'base-b', head);
      }
      await tick();
      expect(launches.size).toBe(1);
      if (scenario === 'advanced') {
        publishedHead = advanced;
        await tick();
        expect(f.snapshot().actions?.at(-1)).toMatchObject({
          advancedFailures: [{ head: advanced, checks: names, verified: true }],
        });
      }
      workerStopped = scenario !== 'unsettled' && scenario !== 'distinct';
      if (scenario === 'parked') {
        pending = true;
        await tick();
        expect(f.snapshot().actions?.at(-1)?.state).toBe('queued');
        pending = false;
      }
      if (scenario === 'restored') {
        target = 'base-a';
      } else {
        target = 'base-b';
        await publish('next', 'base-a', 'base-b', publishedHead);
      }
      if (scenario === 'distinct') failures = [...names, audit];
      await tick();
      if (!workerStopped) {
        expect(
          f.snapshot().actions?.filter(({ action }) => action.kind === 'ci-repair')
        ).toMatchObject([{ state: 'failed', repairSlot: true }]);
        workerStopped = true;
        failures = names;
      }
      await f.reopen();
      await tick();
      await tick();
      expect(launches.size).toBe(1);
      expect(
        f.snapshot().actions?.filter(({ action }) => action.kind === 'ci-repair')
      ).toMatchObject([
        { state: 'failed', attemptedChecks: names },
        ...(scenario === 'distinct' ? [{ state: 'queued', failingChecks: [audit] }] : []),
      ]);
    } finally {
      await f.runtime.dispose();
    }
  }
);

it.each(['closed', 'red', 'pending', 'delayed'] as const)(
  'settles a repair after PR closure (%s)',
  capabilityTests,
  async (scenario) => {
    const head = 'c'.repeat(40);
    const audit = 'Optional audit';
    let observations = 0;
    let closed = false;
    let auditFailed = false;
    let pending = false;
    let workerActive = true;
    const f = fixture(undefined, {}, undefined, {
      observe: () =>
        Effect.sync(() => {
          observations++;
          return closed
            ? { kind: 'closed' as const }
            : pending
              ? { kind: 'pending' as const, comparisonOpen: true as const }
              : { kind: 'failed' as const, head, checks: [auditFailed ? audit : 'E2E Tests'] };
        }),
      run: () => Effect.succeed('pending'),
      finishedWorkerChecks: () => Effect.sync(() => (workerActive ? undefined : ['E2E Tests'])),
    });
    const tick = () => f.run((scheduler) => scheduler.tick(base));
    try {
      await f.run((scheduler) =>
        scheduler.configure({
          revision: -1,
          concurrency: 1,
          allowance: 1,
          paused: false,
        })
      );
      f.setIssues([]);
      f.proposeActions([]);
      const current = f.snapshot();
      expect(
        await f.runtime.runPromise(
          f.store.save({
            ...current,
            revision: current.revision + 1,
            actions: [
              repairSource(head, 'moved', 'old-base', 'new-base', base, current.revision + 1),
            ],
          })
        )
      ).toBe(true);
      await tick();
      const running = f.snapshot();
      const repair = running.actions?.find(({ action }) => action.kind === 'ci-repair');
      if (repair?.state !== 'running') throw new Error('Missing running CI repair');
      expect(
        await f.runtime.runPromise(
          f.store.save({
            ...running,
            revision: running.revision + 1,
            actions: [
              ...(running.actions ?? []),
              { action: implementationAction('dependent', 2, [repair.action.id]), state: 'queued' },
            ],
          })
        )
      ).toBe(true);
      f.beforeSave((next) =>
        Effect.sync(() => {
          if (!next.actions?.some((action) => action.state === 'published' && action.repairRetired))
            return;
          expect(next.actions.find(({ action }) => action.kind === 'ci-repair')?.state).toBe(
            'failed'
          );
          expect(next.actions.find(({ action }) => action.id === 'dependent')?.state).toBe(
            'failed'
          );
        })
      );
      const auditFailure = {
        pr: 42,
        url: 'https://github.com/rafaeltab/wallpaperdb/pull/42',
        branch: 'topic',
        target: 'new-base',
        head,
        checks: [audit],
      };
      if (scenario === 'pending')
        await f.runtime.runPromise(retainCiFailure(f.store, auditFailure));
      const readAfter = f.snapshot().revision;
      closed = true;
      expect(capacityOccupied(await tick())).toBe(1);
      expect(f.snapshot().actions).toMatchObject([
        { state: 'published', repairRetired: true },
        { state: 'failed', repairSlot: true },
        { state: 'failed' },
      ]);
      const reads = observations;
      await f.reopen();
      expect(capacityOccupied(await tick())).toBe(1);
      if (scenario === 'delayed') {
        await f.runtime.runPromise(
          retainCiFailure(f.store, { ...auditFailure, observedAfterRevision: readAfter })
        );
        expect(f.snapshot().actions?.[0]).toMatchObject({ repairRetired: true });
        expect(ciFailureEvidence(f.snapshot().actions ?? [])).toContainEqual(
          expect.objectContaining({
            pr: 42,
            head,
            checks: [audit],
          })
        );
      }
      const reopens = scenario === 'red' || scenario === 'pending';
      if (reopens) {
        closed = false;
        auditFailed = true;
        pending = scenario === 'pending';
        f.setTime(30 * 60 * 1000);
        await tick();
        expect(f.snapshot().actions?.filter(({ state }) => state === 'queued')).toEqual([]);
        pending = true;
      }
      workerActive = false;
      expect(capacityOccupied(await tick())).toBe(0);
      if (reopens) {
        expect(f.snapshot().actions?.[0]).toMatchObject({ repairRetired: undefined });
        expect(f.snapshot().actions?.at(-1)).toMatchObject({
          state: 'queued',
          failingChecks: [audit],
          action: { dependsOn: ['moved'] },
        });
      } else {
        expect(observations).toBe(reads);
      }
    } finally {
      await f.runtime.dispose();
    }
  }
);

it.each(['pinned', 'advanced', 'stopped', 'owning', 'owning advance', 'passed retarget'] as const)(
  'keeps red evidence from a superseded %s read',
  capabilityTests,
  async (scenario) => {
    const head = 'c'.repeat(40);
    const advances =
      scenario === 'advanced' || scenario === 'stopped' || scenario === 'owning advance';
    const publishedHead = advances ? 'd'.repeat(40) : head;
    const audit = 'Optional audit';
    let interposePublication = false;
    let workerStopped = false;
    const f = fixture(undefined, {}, undefined, {
      observe: (comparison) =>
        Effect.gen(function* () {
          if (comparison.target === 'base-b') return { kind: 'pending' as const };
          if (!interposePublication || (scenario === 'stopped' && !workerStopped))
            return { kind: 'failed' as const, head, checks: ['E2E Tests'] };
          const state = yield* f.store.read();
          const revision = state.revision + 1;
          expect(
            yield* f.store.save({
              ...state,
              revision,
              actions: [
                ...(state.actions ?? []),
                repairSource(publishedHead, 'next', 'base-a', 'base-b', publishedHead, revision),
              ],
            })
          ).toBe(true);
          return {
            kind: 'failed' as const,
            head: publishedHead,
            checks: [audit],
            workerVerified: advances || undefined,
          };
        }),
      run: () =>
        Effect.sync(() => {
          if (scenario !== 'stopped' || !interposePublication) return 'pending';
          workerStopped = true;
          return { kind: 'stopped', attemptedChecks: ['E2E Tests'] };
        }),
    });
    const tick = () => f.run((scheduler) => scheduler.tick(base));
    try {
      await f.run((scheduler) =>
        scheduler.configure({ revision: -1, concurrency: 1, allowance: 1, paused: false })
      );
      f.setIssues([]);
      f.proposeActions([]);
      const state = f.snapshot();
      expect(
        await f.runtime.runPromise(
          f.store.save({
            ...state,
            revision: state.revision + 1,
            actions: [repairSource(head, 'first', 'main', 'base-a', base, state.revision + 1)],
          })
        )
      ).toBe(true);
      if (
        scenario === 'owning' ||
        scenario === 'owning advance' ||
        scenario === 'passed retarget'
      ) {
        const snapshot = f.snapshot();
        const revision = snapshot.revision + 1;
        const next = repairSource(
          publishedHead,
          'next',
          'base-a',
          'base-b',
          publishedHead,
          revision
        );
        const publication: ActionRecord =
          scenario === 'passed retarget'
            ? {
                ...next,
                action: {
                  kind: 'ci-repair',
                  id: 'next',
                  pr: 42,
                  head,
                  dependsOn: ['first'],
                  reason: 'CI passed after retargeting',
                },
                result: { ...next.result, passingChecks: [audit] },
              }
            : next;
        expect(
          await f.runtime.runPromise(
            f.store.save({
              ...snapshot,
              revision,
              actions: [...(snapshot.actions ?? []), publication],
            })
          )
        ).toBe(true);
        const failure = {
          pr: 42,
          url: 'https://github.com/rafaeltab/wallpaperdb/pull/42',
          branch: 'topic',
          target: 'base-a',
          head: publishedHead,
          checks: [audit],
          observedAfterRevision: snapshot.revision,
          observedAtRevision: snapshot.revision,
        };
        const recorded = await f.runtime.runPromise(retainCiFailure(f.store, failure));
        expect(currentCiRepairComparisons(recorded.state.actions ?? [])).toContainEqual(
          expect.objectContaining({ pr: 42, head: publishedHead, target: 'base-b', revision })
        );
        if (scenario === 'passed retarget') {
          expect(recorded.record).toBeUndefined();
          expect(recorded.state.revision).toBe(revision);
          expect(ciFailureEvidence(recorded.state.actions ?? [])).toEqual([]);
          return;
        }
      } else {
        if (advances) await tick();
        interposePublication = true;
        await tick();
      }
      expect(f.snapshot().actions?.[0]).not.toHaveProperty('repairObservedRevision');
      expect(ciFailureEvidence(f.snapshot().actions ?? [])).toContainEqual(
        expect.objectContaining({
          pr: 42,
          head: publishedHead,
          checks: [audit],
        })
      );
      await f.reopen();
      await tick();
      expect(f.snapshot().actions?.at(-1)).toMatchObject({
        state: 'queued',
        action: { dependsOn: ['next'], head: publishedHead },
        failingChecks: [audit],
      });
    } finally {
      await f.runtime.dispose();
    }
  }
);

it.each(['passing checks', 'target confirmation', 'target recheck'] as const)(
  'keeps %s after a delayed owning observation',
  capabilityTests,
  async (scenario) => {
    const head = 'c'.repeat(40);
    const olderHead = scenario === 'target recheck' ? 'd'.repeat(40) : head;
    const audit = 'Optional audit';
    const e2e = 'E2E Tests';
    const comparison = {
      pr: 42,
      url: 'https://github.com/rafaeltab/wallpaperdb/pull/42',
      branch: 'topic',
      target: 'base-a',
      head,
      checks: [e2e],
    };
    const f = fixture();
    const append = (records: readonly ActionRecord[]) => {
      const state = f.snapshot();
      return f.runtime.runPromise(
        f.store.save({
          ...state,
          revision: state.revision + 1,
          actions: [...(state.actions ?? []), ...records],
        })
      );
    };
    try {
      const revision = f.snapshot().revision + 1;
      const current = repairSource(head, 'current', 'base-b', 'base-a', head, revision);
      const older = repairSource(olderHead, 'older', 'main', 'base-b', base, revision - 1);
      expect(await append([older, current])).toBe(true);
      const observedAfterRevision = f.snapshot().revision;
      if (scenario === 'passing checks') {
        expect(
          await append([
            {
              ...current,
              action: {
                kind: 'ci-repair',
                id: 'passed',
                pr: 42,
                head,
                dependsOn: ['current'],
                reason: 'CI passed',
              },
              publishedRevision: observedAfterRevision + 1,
              result: { ...current.result, passingChecks: [e2e] },
            },
          ])
        ).toBe(true);
        await f.reopen();
        const stale = await f.runtime.runPromise(
          retainCiFailure(f.store, {
            ...comparison,
            observedAfterRevision,
            observedAtRevision: observedAfterRevision,
          })
        );
        expect(stale.record).toBeUndefined();
        expect(ciFailureEvidence(f.snapshot().actions ?? [])).toEqual([]);
        const fresh = await f.runtime.runPromise(
          retainCiFailure(f.store, {
            ...comparison,
            observedAfterRevision,
            observedAtRevision: f.snapshot().revision,
          })
        );
        expect(fresh.record).toMatchObject({ state: 'queued', failingChecks: [e2e] });
      } else {
        const confirmed = await f.runtime.runPromise(
          retainCiFailure(f.store, { ...comparison, observedAfterRevision })
        );
        expect(confirmed.record).toMatchObject({
          state: 'queued',
          action: { dependsOn: ['current'] },
        });
        const confirmedRevision = f.snapshot().revision;
        await f.runtime.runPromise(
          retainCiFailure(f.store, { ...comparison, observedAfterRevision: confirmedRevision })
        );
        expect(f.snapshot().revision).toBe(confirmedRevision);
        await f.reopen();
        const olderObservation = {
          ...comparison,
          target: 'base-b',
          head: olderHead,
          checks: [audit],
          observedAfterRevision:
            scenario === 'target recheck' ? confirmedRevision : observedAfterRevision,
        };
        const stale = await f.runtime.runPromise(
          retainCiFailure(f.store, olderObservation, { verifyCurrent: Effect.succeed(false) })
        );
        expect(stale.record).toBeUndefined();
        expect(f.snapshot().actions?.[0]).not.toHaveProperty('repairObservedRevision');
        expect(ciFailureEvidence(f.snapshot().actions ?? [])).toContainEqual(
          expect.objectContaining({
            pr: 42,
            head: olderHead,
            checks: [audit],
          })
        );
        if (scenario === 'target recheck') {
          const restored = await f.runtime.runPromise(
            retainCiFailure(
              f.store,
              {
                ...olderObservation,
                observedAfterRevision: f.snapshot().revision,
              },
              { verifyCurrent: Effect.succeed(true) }
            )
          );
          expect(restored.record).toMatchObject({
            state: 'queued',
            action: { head: olderHead, dependsOn: ['older'] },
          });
        }
      }
    } finally {
      await f.runtime.dispose();
    }
  }
);

it.each(['unavailable', 'paused', 'allowed'] as const)(
  'reconciles instead of launching unless the repair preflight remains authorized (%s)',
  capabilityTests,
  async (scenario) => {
    const head = 'c'.repeat(40);
    const checks = ['E2E Tests'];
    const stopped = { kind: 'stopped' as const, attemptedChecks: ['Earlier audit'] };
    let paused = false;
    const dispatches: boolean[] = [];
    const layer = CiRepairLive.pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.succeed(RebaseSource, {
            boundary: () =>
              Effect.gen(function* () {
                if (scenario === 'unavailable')
                  return yield* Effect.fail(
                    new Unavailable({ operation: 'git-boundary', cause: null })
                  );
                paused = scenario === 'paused';
                return head;
              }),
            remoteHead: () => Effect.die('Unexpected remote head read'),
            replay: () => Effect.die('Unexpected replay'),
            retainResolution: () => Effect.die('Unexpected resolution'),
            publish: () => Effect.die('Unexpected publication'),
          }),
          Layer.succeed(CiRepairChecks, {
            observe: () => Effect.succeed({ kind: 'failed', head, checks }),
          }),
          Layer.succeed(CiRepairWorker, {
            run: (_, __, { allowLaunch }) =>
              Effect.sync(() => {
                dispatches.push(allowLaunch);
                if (scenario === 'unavailable') return stopped;
                return allowLaunch ? 'pending' : 'parked';
              }),
            ownsHead: () => Effect.die('Unexpected worker provenance read'),
            release: () => Effect.void,
          })
        )
      )
    );
    const expected = scenario === 'allowed';
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const repair = yield* CiRepair;
        return yield* repair.run(
          {
            id: 'repair',
            kind: 'ci-repair',
            reason: 'Failed CI',
            dependsOn: ['rebase'],
            pr: 42,
            head,
          },
          {
            pr: 42,
            url: 'https://github.com/rafaeltab/wallpaperdb/pull/42',
            branch: 'topic',
            head,
            target: 'new-base',
            previousTarget: 'old-base',
            previousHead: base,
            onto: base,
            previousChecks: [],
          },
          {
            allowLaunch: true,
            retainFailures: (observed) =>
              Effect.succeed(observed.kind === 'failed' ? observed.checks : []),
            authorizeLaunch: () => Effect.sync(() => !paused),
          }
        );
      }).pipe(Effect.provide(layer))
    );
    expect(result).toEqual(scenario === 'unavailable' ? stopped : expected ? 'pending' : 'parked');
    expect(dispatches).toEqual([expected]);
  }
);

it.each(['pending', 'foreign'] as const)(
  'retains raw CI failures for an advanced head with %s worker ownership',
  capabilityTests,
  async (ownership) => {
    const head = 'c'.repeat(40);
    const advanced = 'd'.repeat(40);
    const repair = {
      id: 'repair',
      kind: 'ci-repair' as const,
      reason: 'Failed CI',
      dependsOn: ['rebase'] as const,
      pr: 42,
      head,
    };
    const comparison = {
      pr: 42,
      url: 'https://github.com/rafaeltab/wallpaperdb/pull/42',
      branch: 'topic',
      head,
      target: 'new-base',
      previousTarget: 'old-base',
      previousHead: base,
      onto: base,
      previousChecks: [],
    };
    const rawFailure = { head: advanced, checks: ['E2E Tests', 'Optional audit'] };
    const layer = CiRepairLive.pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.succeed(RebaseSource, {
            boundary: () => Effect.die('Unexpected boundary preparation'),
            remoteHead: () => Effect.die('Unexpected remote head read'),
            replay: () => Effect.die('Unexpected replay'),
            retainResolution: () => Effect.die('Unexpected resolution'),
            publish: () => Effect.die('Unexpected publication'),
          }),
          Layer.succeed(CiRepairChecks, {
            observe: () =>
              Effect.succeed({ kind: 'failed', head: advanced, checks: ['E2E Tests'], rawFailure }),
          }),
          Layer.succeed(CiRepairWorker, {
            run: () => Effect.die('Unexpected worker launch'),
            ownsHead: (action, currentComparison, liveHead) =>
              Effect.sync(() => {
                expect(action).toEqual(repair);
                expect(currentComparison).toEqual(comparison);
                expect(liveHead).toBe(advanced);
                return ownership;
              }),
            release: () => Effect.die('Unexpected release'),
          })
        )
      )
    );
    const observation = await Effect.runPromise(
      Effect.gen(function* () {
        return yield* (yield* CiRepair).observe(comparison, repair);
      }).pipe(Effect.provide(layer))
    );
    expect(observation).toEqual(
      ownership === 'pending'
        ? { kind: 'pending', rawFailure }
        : {
            kind: 'superseded',
            live: { branch: 'topic', target: 'new-base', head: advanced },
            rawFailure,
          }
    );
  }
);

it.each(['closed', 'superseded'] as const)(
  'reactivates an unstarted repair when a %s comparison is restored',
  capabilityTests,
  async (interruption) => {
    const head = 'c'.repeat(40);
    const failure = {
      pr: 42,
      url: 'https://github.com/rafaeltab/wallpaperdb/pull/42',
      head,
      branch: 'topic',
      target: 'new-base',
      checks: ['E2E Tests'],
    };
    let interrupted = true;
    const launched: string[] = [];
    const f = fixture(undefined, {}, undefined, {
      observe: () =>
        Effect.sync(() =>
          interrupted
            ? { kind: interruption }
            : { kind: 'failed' as const, head, checks: failure.checks }
        ),
      run: ({ id }) =>
        Effect.sync(() => {
          launched.push(id);
          return 'pending';
        }),
    });
    const tick = () => f.run((scheduler) => scheduler.tick(base));
    try {
      await f.run((scheduler) =>
        scheduler.configure({
          revision: -1,
          concurrency: 1,
          allowance: 1,
          paused: false,
        })
      );
      f.setIssues([]);
      f.proposeActions([]);
      const current = f.snapshot();
      expect(
        await f.runtime.runPromise(
          f.store.save({
            ...current,
            revision: current.revision + 1,
            actions: [
              repairSource(head, 'moved', 'old-base', 'new-base', base, current.revision + 1),
            ],
          })
        )
      ).toBe(true);
      const observeFailure = () => f.runtime.runPromise(retainCiFailure(f.store, failure));
      const { record: first } = await observeFailure();
      expect(first?.state).toBe('queued');

      await tick();
      expect(launched).toEqual([]);
      expect(f.snapshot().actions?.at(-1)).toMatchObject({ state: 'failed' });

      interrupted = false;
      await f.reopen();
      if (interruption === 'closed') {
        expect(f.snapshot().actions?.[0]).toMatchObject({ repairRetired: true });
        await tick();
        expect(launched).toEqual([]);
        f.setTime(15 * 60 * 1000);
      }
      await tick();
      const reopened = f.snapshot().actions?.at(-1);
      expect(reopened?.state).toBe('running');
      expect(reopened?.action.id).not.toBe(first?.action.id);
      expect(launched).toEqual([reopened?.action.id]);
    } finally {
      await f.runtime.dispose();
    }
  }
);

it.each(['adding', 'removing'] as const)(
  'uses the policy saved while %s an exclusion before recording a failure',
  capabilityTests,
  async (change) => {
    const head = 'c'.repeat(40);
    const excluded = 'Optional audit';
    const adding = change === 'adding';
    const observed = adding ? [excluded] : [excluded, 'E2E Tests'];
    const store = controlledScheduleStore();
    const current = await Effect.runPromise(store.read());
    const state = {
      ...current,
      revision: current.revision + 1,
      ignoredCiChecks: adding ? [] : [excluded],
      actions: [repairSource(head, 'moved', 'main', 'new-base', base, current.revision + 1)],
    };
    expect(await Effect.runPromise(store.save(state))).toBe(true);
    let changed = false;
    const concurrent: ScheduleStore = {
      ...store,
      save: (next, guards) =>
        Effect.gen(function* () {
          if (!changed) {
            changed = true;
            expect(
              yield* store.save({
                ...state,
                revision: state.revision + 1,
                ignoredCiChecks: adding ? [excluded] : [],
              })
            ).toBe(true);
          }
          return yield* store.save(next, guards);
        }),
    };
    const retained = await Effect.runPromise(
      retainCiFailure(concurrent, {
        pr: 42,
        url: 'https://github.com/rafaeltab/wallpaperdb/pull/42',
        head,
        branch: 'topic',
        target: 'new-base',
        checks: observed,
      })
    );
    expect(retained.state.ignoredCiChecks).toEqual(adding ? [excluded] : []);
    expect(ciFailureEvidence(retained.state.actions ?? [])).toEqual(
      adding ? [] : [{ pr: 42, head, checks: observed, recordedRevision: retained.state.revision }]
    );
    if (adding) {
      expect(retained.record).toBeUndefined();
      expect(retained.state.actions).toHaveLength(1);
    } else {
      expect(retained.record).toMatchObject({ state: 'queued', failingChecks: observed });
    }
  }
);

it(
  'preserves raw scheduler observations when exclusions change before recording',
  capabilityTests,
  async () => {
    const head = 'c'.repeat(40);
    const failed = ['Optional audit', 'E2E Tests'];
    let observation: Effect.Success<ReturnType<CiRepair['observe']>> = {
      kind: 'failed',
      head,
      checks: [failed[1]],
      rawFailure: { head, checks: failed },
    };
    let policyChanges = false;
    const f = fixture(undefined, {}, undefined, {
      observe: () =>
        Effect.gen(function* () {
          if (policyChanges) {
            policyChanges = false;
            yield* Effect.promise(() => configure([]));
          }
          return observation;
        }),
      run: () => Effect.succeed('pending'),
    });
    const configure = (ignoredCiChecks: readonly string[]) =>
      f.run((scheduler) =>
        scheduler.configure({
          revision: f.snapshot().controlsRevision ?? f.snapshot().revision,
          concurrency: 1,
          allowance: 1,
          paused: false,
          ignoredCiChecks,
        })
      );
    const tick = () => f.run((scheduler) => scheduler.tick(base));
    try {
      expect(await configure([failed[0]])).toBe('saved');
      f.setIssues([]);
      f.proposeActions([]);
      const state = f.snapshot();
      expect(
        await f.runtime.runPromise(
          f.store.save({
            ...state,
            revision: state.revision + 1,
            actions: [repairSource(head, 'moved', 'main', 'new-base', base, state.revision + 1)],
          })
        )
      ).toBe(true);
      policyChanges = true;
      await tick();
      expect(ciFailureEvidence(f.snapshot().actions ?? [])).toContainEqual(
        expect.objectContaining({
          pr: 42,
          head,
          checks: failed,
        })
      );
      observation = {
        kind: 'passing',
        head,
        checks: ['Build, Lint, and Test', failed[1], 'Container E2E Tests'],
      };
      await tick();
      expect(f.snapshot().actions?.at(-1)).toMatchObject({ state: 'running' });
    } finally {
      await f.runtime.dispose();
    }
  }
);

it(
  'verifies a restored worker head on its original target after it passed on another target',
  capabilityTests,
  async () => {
    const head = 'c'.repeat(40);
    const advanced = 'd'.repeat(40);
    const live = { pr: 42, head: advanced, branch: 'topic', target: 'base-a' };
    const checks = ['E2E Tests'];
    const f = fixture(undefined, {}, undefined, {
      observe: (comparison, _, verify) =>
        Effect.succeed(
          comparison.target !== live.target
            ? { kind: 'superseded' as const, live }
            : verify
              ? { kind: 'passing' as const, head: advanced, checks }
              : { kind: 'pending' as const }
        ),
      run: () => Effect.die('Unexpected repair launch'),
    });
    const tick = () => f.run((scheduler) => scheduler.tick(base));
    try {
      await f.run((scheduler) =>
        scheduler.configure({ revision: -1, concurrency: 1, allowance: 1, paused: false })
      );
      f.setIssues([]);
      f.proposeActions([]);
      const state = f.snapshot();
      const targetB = repairSource(
        advanced,
        'move-to-b',
        'base-a',
        'base-b',
        advanced,
        state.revision + 1
      );
      expect(
        await f.runtime.runPromise(
          f.store.save({
            ...state,
            revision: state.revision + 1,
            actions: [
              repairSource(head, 'first-base', 'main', live.target, base, state.revision),
              {
                action: {
                  kind: 'ci-repair',
                  id: 'old-repair',
                  reason: 'Repair',
                  pr: 42,
                  head,
                  dependsOn: ['first-base'],
                },
                state: 'failed',
                reason: 'Worker stopped',
                attemptedChecks: checks,
                failedHead: advanced,
                advancedFailures: [
                  { head: advanced, checks, verified: true, observedRevision: state.revision },
                ],
              },
              targetB,
              {
                ...targetB,
                publishedRevision: state.revision + 1,
                result: { ...targetB.result, passingChecks: checks },
                action: {
                  kind: 'ci-repair',
                  id: 'passing-on-b',
                  reason: 'Repair',
                  pr: 42,
                  head: advanced,
                  dependsOn: ['move-to-b'],
                },
              },
            ],
          })
        )
      ).toBe(true);
      expect(ciFailureEvidence(f.snapshot().actions ?? [])).toEqual([]);
      await tick();
      await f.reopen();
      await tick();
      const plan = f.snapshot().actions ?? [];
      expect(rebaseLineage(publishedRebases(plan), live)).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ head: advanced, previousHead: head, target: live.target }),
        ])
      );
      expect(plan.at(-1)).toMatchObject({
        state: 'published',
        action: { head: advanced, dependsOn: ['first-base'] },
        result: { head: advanced },
      });
    } finally {
      await f.runtime.dispose();
    }
  }
);

it.each(['scheduler probe', 'owning read'] as const)(
  'repairs the earlier managed target restored through a %s',
  capabilityTests,
  async (reader) => {
    const url = 'https://github.com/rafaeltab/wallpaperdb/pull/42';
    const head = 'c'.repeat(40);
    const live = { pr: 42, url, head, branch: 'topic', target: 'base-a' };
    const checks = ['E2E Tests'];
    const targets: string[] = [];
    let rerunning = false;
    const f = fixture(undefined, {}, undefined, {
      observe: (comparison) =>
        Effect.succeed(
          comparison.target === live.target
            ? rerunning
              ? { kind: 'pending' as const }
              : { kind: 'failed' as const, head, checks }
            : { kind: 'superseded' as const, live, rawFailure: { head, checks } }
        ),
      run: (_, comparison) =>
        Effect.sync(() => {
          targets.push(comparison.target);
          return 'pending';
        }),
    });
    const tick = () => f.run((scheduler) => scheduler.tick(base));
    try {
      await f.run((scheduler) =>
        scheduler.configure({ revision: -1, concurrency: 1, allowance: 1, paused: false })
      );
      f.setIssues([]);
      f.proposeActions([]);
      const state = f.snapshot();
      const later = repairSource(head, 'latest-base', 'base-a', 'base-b', head, state.revision + 1);
      expect(
        await f.runtime.runPromise(
          f.store.save({
            ...state,
            revision: state.revision + 1,
            actions: [
              repairSource(head, 'first-base', 'main', 'base-a', base, state.revision),
              {
                action: {
                  kind: 'ci-repair',
                  id: 'first-attempt',
                  reason: 'Repair',
                  pr: 42,
                  head,
                  dependsOn: ['first-base'],
                },
                state: 'failed',
                reason: 'Worker stopped',
                attemptedChecks: ['Build, Lint, and Test'],
                failingChecks: ['Build, Lint, and Test'],
                failureObservedRevision: state.revision,
                failedHead: 'd'.repeat(40),
                advancedFailures: [
                  {
                    head: 'd'.repeat(40),
                    checks: ['Build, Lint, and Test'],
                    observedRevision: state.revision,
                    verified: true,
                  },
                ],
              },
              later,
              {
                ...later,
                result: { ...later.result, passingChecks: checks },
                action: {
                  kind: 'ci-repair',
                  id: 'passing-later-target',
                  reason: 'Repair',
                  pr: 42,
                  head,
                  dependsOn: ['latest-base'],
                },
              },
            ],
          })
        )
      ).toBe(true);
      if (reader === 'owning read') {
        await f.runtime.runPromise(retainCiFailure(f.store, { ...live, checks }));
      } else {
        await tick();
        expect(targets).toEqual([]);
        rerunning = true;
        await f.reopen();
        await tick();
        expect(f.snapshot().actions?.at(-1)).toMatchObject({
          state: 'queued',
          failingChecks: checks,
        });
        expect(targets).toEqual([]);
        rerunning = false;
      }
      await f.reopen();
      await tick();
      expect(targets).toEqual(['base-a']);
      expect(f.snapshot().actions?.at(-1)).toMatchObject({
        action: { kind: 'ci-repair', head, dependsOn: ['first-base'] },
        state: 'running',
      });
      rerunning = true;
      await tick();
      expect(ciFailureEvidence(f.snapshot().actions ?? [])).toContainEqual(
        expect.objectContaining({
          pr: 42,
          head,
          checks,
        })
      );
    } finally {
      await f.runtime.dispose();
    }
  }
);

it.each([
  'supersession cleanup',
  'an invalidated pass probe',
  'an owning read',
  'a re-enabled check',
] as const)('retains a restored head failure through %s', capabilityTests, async (path) => {
  const url = 'https://github.com/rafaeltab/wallpaperdb/pull/42';
  const earlier = { pr: 42, url, head: 'c'.repeat(40), branch: 'topic', target: 'base-a' };
  const later = { ...earlier, head: 'd'.repeat(40), target: 'base-b' };
  const e2e = 'E2E Tests';
  const audit = 'Optional audit';
  let sawEarlierFailure = false;
  let auditPassed = false;
  const f = fixture(undefined, {}, undefined, {
    observe: (comparison) =>
      Effect.gen(function* () {
        if (comparison.target === earlier.target)
          return auditPassed
            ? {
                kind: 'passing' as const,
                head: earlier.head,
                checks: [audit, 'Build, Lint, and Test'],
                ignored: [e2e],
                rawFailure: { head: earlier.head, checks: [e2e] },
              }
            : { kind: 'passing' as const, head: earlier.head, checks: [e2e] };
        if (sawEarlierFailure) return { kind: 'superseded' as const, live: earlier };
        sawEarlierFailure = true;
        if (path !== 'supersession cleanup')
          yield* retainCiFailure(f.store, { ...later, checks: [e2e] });
        return {
          kind: 'superseded' as const,
          live: earlier,
          rawFailure: { head: earlier.head, checks: [audit] },
        };
      }),
    run: () => Effect.die('Unexpected repair launch while the audit check is absent'),
  });
  const tick = () => f.run((scheduler) => scheduler.tick(base));
  const configure = (ignoredCiChecks: readonly string[]) =>
    f.run((scheduler) =>
      scheduler.configure({
        revision: f.snapshot().controlsRevision ?? f.snapshot().revision,
        concurrency: 1,
        allowance: 1,
        paused: false,
        ignoredCiChecks,
      })
    );
  try {
    expect(await configure([])).toBe('saved');
    f.setIssues([]);
    f.proposeActions([]);
    const state = f.snapshot();
    expect(
      await f.runtime.runPromise(
        f.store.save({
          ...state,
          revision: state.revision + 1,
          actions: [
            repairSource(
              earlier.head,
              'earlier-base',
              'main',
              earlier.target,
              base,
              state.revision
            ),
            repairSource(
              later.head,
              'later-base',
              earlier.target,
              later.target,
              earlier.head,
              state.revision + 1
            ),
            ...(path === 'an owning read'
              ? [
                  {
                    state: 'failed' as const,
                    action: {
                      kind: 'ci-repair' as const,
                      id: 'exhausted-e2e',
                      pr: 42,
                      head: earlier.head,
                      dependsOn: ['earlier-base'] as const,
                      reason: 'Repair E2E',
                    },
                    reason: 'Worker stopped',
                    attemptedChecks: [e2e],
                    failingChecks: [e2e],
                    failureObservedRevision: state.revision,
                  },
                ]
              : []),
          ],
        })
      )
    ).toBe(true);
    await f.runtime.runPromise(retainCiFailure(f.store, { ...later, checks: [e2e] }));
    if (path === 'supersession cleanup')
      await f.runtime.runPromise(retainCiFailure(f.store, { ...earlier, checks: [e2e] }));
    await tick();
    expect(ciFailureEvidence(f.snapshot().actions ?? [])).toContainEqual(
      expect.objectContaining({
        pr: 42,
        head: earlier.head,
        checks: expect.arrayContaining([audit]),
      })
    );
    if (path !== 'supersession cleanup')
      expect(
        f.snapshot().actions?.find(({ action }) => action.id === 'earlier-base')
      ).not.toHaveProperty('repairObservedRevision');
    if (path === 'an owning read') {
      const { record } = await f.runtime.runPromise(
        retainCiFailure(f.store, { ...earlier, checks: [e2e] })
      );
      expect(record).toMatchObject({
        state: 'queued',
        failingChecks: expect.arrayContaining([audit]),
      });
    }
    if (path === 'a re-enabled check') {
      expect(await configure([audit])).toBe('saved');
      await tick();
      expect(
        f.snapshot().actions?.find(({ action }) => action.id === 'earlier-base')
      ).toHaveProperty('repairObservedRevision');
      expect(
        f
          .snapshot()
          .actions?.some(
            ({ action, state }) =>
              state === 'queued' && action.kind === 'ci-repair' && action.head === earlier.head
          )
      ).toBe(false);
      expect(await configure([])).toBe('saved');
    }
    await f.reopen();
    await tick();
    await tick();
    expect(f.snapshot().actions?.filter(({ state }) => state === 'published')).toHaveLength(2);
    expect(
      f
        .snapshot()
        .actions?.find(
          ({ action, state }) =>
            state === 'queued' && action.kind === 'ci-repair' && action.head === earlier.head
        )
    ).toMatchObject({ state: 'queued', failingChecks: expect.arrayContaining([audit]) });
    if (path === 'a re-enabled check') {
      expect(await configure([e2e])).toBe('saved');
      auditPassed = true;
      await tick();
      expect(f.snapshot().actions?.at(-1)).toMatchObject({
        state: 'published',
        result: { head: earlier.head, passingChecks: [audit, 'Build, Lint, and Test'] },
      });
    }
  } finally {
    await f.runtime.dispose();
  }
});

it(
  'queues the exact retained failure on a same-head retarget while CI is pending',
  capabilityTests,
  async () => {
    const head = 'c'.repeat(40);
    const checks = ['Optional audit'];
    const f = fixture(undefined, {}, undefined, {
      observe: () => Effect.succeed({ kind: 'pending' }),
      run: () => Effect.die('Unexpected worker launch without current red CI'),
    });
    try {
      await f.run((scheduler) =>
        scheduler.configure({ revision: -1, concurrency: 1, allowance: 1, paused: false })
      );
      f.setIssues([]);
      f.proposeActions([]);
      const state = f.snapshot();
      expect(
        await f.runtime.runPromise(
          f.store.save({
            ...state,
            revision: state.revision + 1,
            actions: [repairSource(head, 'first-base', 'main', 'base-a', base, state.revision + 1)],
          })
        )
      ).toBe(true);
      await f.runtime.runPromise(
        retainCiFailure(f.store, {
          pr: 42,
          url: 'https://github.com/rafaeltab/wallpaperdb/pull/42',
          branch: 'topic',
          target: 'base-a',
          head,
          checks,
        })
      );
      const before = f.snapshot();
      expect(
        await f.runtime.runPromise(
          f.store.save({
            ...before,
            revision: before.revision + 1,
            actions: [
              ...(before.actions ?? []),
              repairSource(head, 'next-base', 'base-a', 'base-b', head, before.revision + 1),
            ],
          })
        )
      ).toBe(true);
      await f.reopen();
      await f.run((scheduler) => scheduler.tick(base));
      expect(
        f.snapshot().actions?.filter(({ action }) => action.kind === 'ci-repair')
      ).toMatchObject([
        { state: 'failed', action: { head, dependsOn: ['first-base'] } },
        { state: 'queued', action: { head, dependsOn: ['next-base'] }, failingChecks: checks },
      ]);
    } finally {
      await f.runtime.dispose();
    }
  }
);

it.each(['current', 'retargeted with current attempt', 'retargeted with earlier attempt'] as const)(
  'dispatches only currently failing unattempted checks (%s)',
  capabilityTests,
  async (scenario) => {
    const head = 'c'.repeat(40);
    const exhausted = 'E2E Tests';
    const audit = 'Optional audit';
    let names = [exhausted];
    const launches: (readonly string[])[] = [];
    const checks: CiRepairChecks = {
      observe: () => Effect.sync(() => ({ kind: 'failed' as const, head, checks: names })),
    };
    const workers: CiRepairWorker = {
      run: (_, __, { allowLaunch, failingChecks }) =>
        Effect.sync(() => {
          if (!allowLaunch) return 'parked';
          launches.push(failingChecks);
          return 'pending';
        }),
      ownsHead: () => Effect.die('The repair has not changed the head'),
      release: () => Effect.void,
    };
    const source: RebaseSource = {
      boundary: (_, [pinned]) => Effect.succeed(pinned),
      remoteHead: () => Effect.die('Unexpected remote head read'),
      replay: () => Effect.die('Unexpected replay'),
      retainResolution: () => Effect.die('Unexpected resolution'),
      publish: () => Effect.die('Unexpected publication'),
    };
    const repair = await Effect.runPromise(
      CiRepair.pipe(
        Effect.provide(
          CiRepairLive.pipe(
            Layer.provide(
              Layer.mergeAll(
                Layer.succeed(RebaseSource, source),
                Layer.succeed(CiRepairChecks, checks),
                Layer.succeed(CiRepairWorker, workers)
              )
            )
          )
        )
      )
    );
    const f = fixture(undefined, {}, undefined, repair);
    const tick = () => f.run((scheduler) => scheduler.tick(base));
    try {
      await f.run((scheduler) =>
        scheduler.configure({ revision: -1, concurrency: 1, allowance: 1, paused: false })
      );
      f.setIssues([]);
      f.proposeActions([]);
      const state = f.snapshot();
      const revision = state.revision + 1;
      const retargeted = scenario !== 'current';
      const current = repairSource(
        head,
        'moved',
        retargeted ? 'base-a' : 'main',
        'new-base',
        retargeted ? head : base,
        revision
      );
      const failedPublication = retargeted
        ? repairSource(head, 'earlier', 'main', 'base-a', base, revision - 1)
        : current;
      expect(
        await f.runtime.runPromise(
          f.store.save({
            ...state,
            revision,
            actions: [
              {
                ...failedPublication,
                observedFailures: [{ head, checks: [audit], observedRevision: revision }],
              },
              ...(retargeted ? [current] : []),
              {
                state: 'failed',
                action: {
                  id: 'exhausted',
                  kind: 'ci-repair',
                  pr: 42,
                  head,
                  reason: 'Repair E2E',
                  dependsOn: [scenario === 'retargeted with earlier attempt' ? 'earlier' : 'moved'],
                },
                reason: 'Worker stopped',
                failingChecks: [exhausted],
                failureObservedRevision: revision,
                attemptedChecks: [exhausted],
              },
            ],
          })
        )
      ).toBe(true);
      await tick();
      await tick();
      expect(launches).toEqual([]);
      expect(f.snapshot().actions?.at(-1)).toMatchObject({
        state: 'queued',
        action: { dependsOn: ['moved'] },
        failingChecks: expect.arrayContaining([audit]),
      });
      names = [exhausted, audit];
      await tick();
      expect(launches).toEqual([[audit]]);
    } finally {
      await f.runtime.dispose();
    }
  }
);

it(
  'retains the selected comparison and failure when CI cannot verify repository identity',
  capabilityTests,
  async () => {
    const head = 'c'.repeat(40);
    const audit = 'Optional audit';
    const passing = ['Build, Lint, and Test', 'E2E Tests', 'Container E2E Tests', audit];
    const comparison = {
      pr: 42,
      url: 'https://github.com/rafaeltab/wallpaperdb/pull/42',
      branch: 'topic',
      target: 'new-base',
      head,
    };
    let sameRepository = false;
    const checks = ciRepairChecks(
      {
        observe: () =>
          Effect.sync(() => ({
            ...comparison,
            sameRepository,
            open: true,
            targetHead: base,
            checks: passing.map((name) => ({ name, state: 'passed' as const })),
          })),
      },
      {
        remoteHead: () => Effect.succeed(head),
        boundary: () => Effect.die('The head has not advanced'),
      },
      Effect.succeed([])
    );
    const f = fixture(undefined, {}, undefined, {
      observe: (publication, _, verify) => checks.observe(publication, verify ?? false),
      run: () => Effect.die('Unexpected repair launch'),
    });
    try {
      await f.run((scheduler) =>
        scheduler.configure({ revision: -1, concurrency: 1, allowance: 1, paused: false })
      );
      f.setIssues([]);
      f.proposeActions([]);
      const state = f.snapshot();
      const revision = state.revision + 1;
      expect(
        await f.runtime.runPromise(
          f.store.save({
            ...state,
            revision,
            actions: [
              {
                ...repairSource(head, 'moved', 'main', comparison.target, base, revision),
                observedFailures: [{ head, checks: [audit], observedRevision: revision }],
              },
            ],
          })
        )
      ).toBe(true);
      await f.run((scheduler) => scheduler.tick(base));
      const retained = f.snapshot().actions ?? [];
      expect(retained).toHaveLength(1);
      expect(retained[0]).not.toHaveProperty('repairRetired');
      expect(currentCiRepairComparisons(retained)).toMatchObject([comparison]);
      expect(ciFailureEvidence(retained)).toEqual([
        { pr: 42, head, checks: [audit], recordedRevision: revision },
      ]);

      sameRepository = true;
      await f.run((scheduler) => scheduler.tick(base));
      const verified = f.snapshot().actions ?? [];
      expect(verified).toHaveLength(2);
      expect(verified[1]).toMatchObject({
        state: 'published',
        action: { kind: 'ci-repair', pr: 42, head, dependsOn: ['moved'] },
        result: { pr: 42, url: comparison.url, head, passingChecks: passing },
      });
      expect(ciFailureEvidence(verified)).toEqual([]);
    } finally {
      await f.runtime.dispose();
    }
  }
);

it.each([false, true])(
  'preserves a reopened failure recorded during a closed read (already queued: %s)',
  capabilityTests,
  async (alreadyQueued) => {
    const head = 'c'.repeat(40);
    const failure = {
      pr: 42,
      url: 'https://github.com/rafaeltab/wallpaperdb/pull/42',
      head,
      branch: 'topic',
      target: 'new-base',
      checks: ['E2E Tests'],
    };
    let reopened: Effect.Effect<unknown, Unavailable> = Effect.void;
    const f = fixture(undefined, {}, undefined, {
      observe: () => reopened.pipe(Effect.as({ kind: 'closed' as const })),
      run: () => Effect.die('Unexpected repair launch'),
    });
    reopened = retainCiFailure(f.store, failure);
    try {
      await f.run((scheduler) =>
        scheduler.configure({ revision: -1, concurrency: 1, allowance: 1, paused: false })
      );
      f.setIssues([]);
      f.proposeActions([]);
      const state = f.snapshot();
      expect(
        await f.runtime.runPromise(
          f.store.save({
            ...state,
            revision: state.revision + 1,
            actions: [
              repairSource(head, 'moved', 'main', failure.target, base, state.revision + 1),
            ],
          })
        )
      ).toBe(true);
      if (alreadyQueued) await f.runtime.runPromise(reopened);
      await f.run((scheduler) => scheduler.tick(base));
      const records = f.snapshot().actions ?? [];
      expect(records[0]).not.toHaveProperty('repairRetired');
      expect(records[1]).toMatchObject({ state: 'queued', failingChecks: failure.checks });
    } finally {
      await f.runtime.dispose();
    }
  }
);

it.each(['newer repair', 'restored conflict result'] as const)(
  'admits a consumer using the %s on the current comparison',
  capabilityTests,
  async (scenario) => {
    const initial = 'b'.repeat(40);
    const older = 'c'.repeat(40);
    const latest = 'd'.repeat(40);
    const restored = scenario === 'restored conflict result';
    const currentHead = restored ? initial : latest;
    const reference = restored ? 'resolved' : 'moved';
    const f = fixture();
    try {
      await f.run((scheduler) =>
        scheduler.configure({ revision: -1, concurrency: 1, allowance: 1, paused: false })
      );
      f.proposeActions([]);
      f.setIssues([
        issue(1),
        {
          ...issue(2),
          blockers: [1],
          prerequisite: { base: currentHead, prBase: 'new-base', evidence: 'Passing current CI' },
        },
      ]);
      f.setAvailableCode([{ issue: 1, pr: 42, commit: currentHead }], 42);
      f.setObservedBase({ open: true, head: currentHead });
      const state = f.snapshot();
      const rebase = repairSource(initial, 'moved', 'main', 'new-base', base, state.revision);
      const publication = (head: string, id: string, revision: number): ActionRecord => ({
        ...repairSource(head, id, 'new-base', 'new-base', initial, revision),
        action: {
          kind: 'ci-repair',
          id,
          reason: 'Repair from original comparison',
          pr: 42,
          head: initial,
          dependsOn: ['moved'],
        },
      });
      expect(
        await f.runtime.runPromise(
          f.store.save({
            ...state,
            revision: state.revision + 1,
            actions: [
              {
                ...rebase,
                ...(restored && {
                  repairObservedHead: initial,
                  repairObservedRevision: state.revision + 1,
                }),
              },
              {
                ...rebase,
                action: {
                  kind: 'conflict-resolution',
                  id: 'resolved',
                  reason: 'Resolve conflict',
                  dependsOn: [],
                  rebase: 'moved',
                },
              },
              publication(older, 'older-repair', state.revision),
              publication(latest, 'newer-repair', restored ? state.revision : state.revision + 1),
              {
                state: 'queued',
                action: {
                  ...implementationAction('consumer', 2, [reference]),
                  base: { kind: 'action', id: reference, issue: 1 },
                },
              },
            ],
          })
        )
      ).toBe(true);
      await f.run((scheduler) => scheduler.tick(base));
      expect(f.snapshot().admissions).toMatchObject([{ issue: 2, base: currentHead }]);
    } finally {
      await f.runtime.dispose();
    }
  }
);

it(
  'preserves a repair and its consumer when a supersession read outlives restoration',
  capabilityTests,
  async () => {
    const head = 'c'.repeat(40);
    const failure = {
      pr: 42,
      url: 'https://github.com/rafaeltab/wallpaperdb/pull/42',
      head,
      branch: 'topic',
      target: 'base-b',
      checks: ['E2E Tests'],
    };
    let restored: Effect.Effect<unknown, Unavailable> = Effect.void;
    const f = fixture(undefined, {}, undefined, {
      observe: (comparison) =>
        comparison.target === failure.target
          ? restored.pipe(Effect.as({ kind: 'closed' as const }))
          : Effect.succeed({ kind: 'pending' }),
      run: () => Effect.die('Unexpected repair launch'),
    });
    restored = retainCiFailure(f.store, failure);
    try {
      await f.run((scheduler) =>
        scheduler.configure({ revision: -1, concurrency: 1, allowance: 1, paused: false })
      );
      f.setIssues([]);
      f.proposeActions([]);
      const state = f.snapshot();
      expect(
        await f.runtime.runPromise(
          f.store.save({
            ...state,
            revision: state.revision + 1,
            actions: [
              {
                ...repairSource(head, 'base-a', 'main', 'base-a', base, state.revision),
                repairObservedHead: head,
                repairObservedRevision: state.revision + 1,
              },
              repairSource(head, 'base-b', 'base-a', 'base-b', head, state.revision),
              {
                action: {
                  kind: 'ci-repair',
                  id: 'repair-b',
                  reason: 'Failed CI',
                  pr: 42,
                  head,
                  dependsOn: ['base-b'],
                },
                state: 'queued',
                failingChecks: failure.checks,
              },
              { action: implementationAction('consumer', 2, ['repair-b']), state: 'queued' },
            ],
          })
        )
      ).toBe(true);
      await f.run((scheduler) => scheduler.tick(base));
      expect(f.snapshot().actions?.slice(-2)).toMatchObject([
        { state: 'queued' },
        { state: 'queued' },
      ]);
    } finally {
      await f.runtime.dispose();
    }
  }
);

it(
  'retains a failed check excluded at publication until that check passes on the same head',
  capabilityTests,
  async () => {
    const head = 'c'.repeat(40);
    const name = 'E2E Tests';
    const passed = ['Build, Lint, and Test', 'Container E2E Tests'];
    let current: Effect.Success<ReturnType<CiRepair['observe']>> = {
      kind: 'failed',
      head,
      checks: [name],
    };
    const f = fixture(undefined, {}, undefined, {
      observe: () => Effect.sync(() => current),
      run: () => Effect.succeed(current.kind === 'passing' ? 'parked' : 'pending'),
    });
    const tick = () => f.run((scheduler) => scheduler.tick(base));
    const updatePolicy = (ignoredCiChecks: readonly string[]) => {
      const state = f.snapshot();
      return f.run((scheduler) =>
        scheduler.configure({
          revision: state.revision,
          concurrency: 1,
          allowance: 1,
          paused: false,
          ignoredCiChecks,
        })
      );
    };
    const failures = () => ciFailureEvidence(f.snapshot().actions ?? []);
    try {
      expect(await updatePolicy([])).toBe('saved');
      f.setIssues([]);
      f.proposeActions([]);
      const state = f.snapshot();
      expect(
        await f.runtime.runPromise(
          f.store.save({
            ...state,
            revision: state.revision + 1,
            actions: [repairSource(head, 'moved', 'main', 'new-base', base, state.revision + 1)],
          })
        )
      ).toBe(true);
      await tick();
      current = { kind: 'passing', head, checks: passed };
      await tick();
      expect(f.snapshot().actions?.at(-1)).toMatchObject({ state: 'queued' });
      expect(failures()).toMatchObject([{ pr: 42, head, checks: [name] }]);
      expect(await updatePolicy([name])).toBe('saved');
      current = { ...current, ignored: [name] };
      await tick();
      expect(f.snapshot().actions?.at(-1)).toMatchObject({
        state: 'published',
        result: { passingChecks: passed },
      });
      expect(failures()).toMatchObject([{ pr: 42, head, checks: [name] }]);
      expect(await updatePolicy([])).toBe('saved');
      current = { kind: 'pending' };
      await tick();
      expect(f.snapshot().actions?.at(-1)).toMatchObject({
        state: 'queued',
        failingChecks: [name],
      });
      expect(new Set(failures().flatMap((failure) => failure.checks))).toEqual(new Set([name]));
      current = { kind: 'passing', head, checks: [...passed, name] };
      await tick();
      expect(failures()).toEqual([]);
    } finally {
      await f.runtime.dispose();
    }
  }
);

it(
  'does not replan when a pending repair only advances its passing-CI probe',
  capabilityTests,
  async () => {
    const head = 'c'.repeat(40);
    let plans = 0;
    const f = fixture({ read: () => undefined, propose: () => plans++ }, {}, undefined, {
      observe: () => Effect.succeed({ kind: 'pending' }),
      run: () => Effect.die('Unexpected repair launch'),
    });
    const tick = () => f.run((scheduler) => scheduler.tick(base));
    try {
      await f.run((scheduler) =>
        scheduler.configure({ revision: -1, concurrency: 2, allowance: 1, paused: false })
      );
      f.setIssues([issue(1)]);
      f.proposeActions([]);
      const state = f.snapshot();
      expect(
        await f.runtime.runPromise(
          f.store.save({
            ...state,
            revision: state.revision + 1,
            actions: [repairSource(head, 'moved', 'main', 'new-base', base, state.revision + 1)],
          })
        )
      ).toBe(true);
      await f.runtime.runPromise(
        retainCiFailure(f.store, {
          pr: 42,
          url: 'https://github.com/rafaeltab/wallpaperdb/pull/42',
          head,
          branch: 'topic',
          target: 'new-base',
          checks: ['E2E Tests'],
        })
      );
      await tick();
      await tick();
      await tick();
      expect(plans).toBe(1);
      expect(f.snapshot().actions?.at(-1)).toMatchObject({ state: 'queued' });
    } finally {
      await f.runtime.dispose();
    }
  }
);

it.each(['an exclusion changes', 'a newer head fails'] as const)(
  'preserves a repair and its dependent when %s during worker shutdown',
  capabilityTests,
  async (change) => {
    const head = 'c'.repeat(40);
    const advanced = 'd'.repeat(40);
    const name = 'E2E Tests';
    const newer = 'Container E2E Tests';
    const policyChange = change === 'an exclusion changes';
    let stopping = false;
    let duringFinalObservation: Effect.Effect<void, Unavailable> = Effect.void;
    let observation: Effect.Success<ReturnType<CiRepair['observe']>> = {
      kind: 'failed',
      head,
      checks: [name],
    };
    const f = fixture(undefined, {}, undefined, {
      observe: () => Effect.as(duringFinalObservation, observation),
      run: () =>
        Effect.sync(() => {
          if (!stopping) return 'pending';
          duringFinalObservation = policyChange
            ? Effect.promise(() => configure([name]))
            : retainCiFailure(f.store, {
                pr: 42,
                url: 'https://github.com/rafaeltab/wallpaperdb/pull/42',
                head: advanced,
                branch: 'topic',
                target: 'new-base',
                checks: [newer],
              }).pipe(Effect.asVoid);
          return { kind: 'stopped' as const, attemptedChecks: [name] };
        }),
    });
    const tick = () => f.run((scheduler) => scheduler.tick(base));
    const configure = async (ignoredCiChecks: readonly string[]) => {
      const state = f.snapshot();
      expect(
        await f.run((scheduler) =>
          scheduler.configure({
            revision: state.controlsRevision ?? state.revision,
            concurrency: 1,
            allowance: 1,
            paused: false,
            ignoredCiChecks,
          })
        )
      ).toBe('saved');
    };
    try {
      await configure([]);
      f.setIssues([]);
      f.proposeActions([]);
      const state = f.snapshot();
      expect(
        await f.runtime.runPromise(
          f.store.save({
            ...state,
            revision: state.revision + 1,
            actions: [repairSource(head, 'moved', 'main', 'new-base', base, state.revision + 1)],
          })
        )
      ).toBe(true);
      await tick();
      if (!policyChange) {
        observation = { kind: 'failed', head: advanced, checks: [name] };
        await tick();
        observation = { kind: 'failed', head, checks: [name] };
      }
      const active = f.snapshot();
      const repair = active.actions?.at(-1)?.action;
      if (repair?.kind !== 'ci-repair') throw new Error('Missing repair');
      expect(
        await f.runtime.runPromise(
          f.store.save({
            ...active,
            revision: active.revision + 1,
            actions: [
              ...(active.actions ?? []),
              { action: implementationAction('consumer', 2, [repair.id]), state: 'queued' },
            ],
          })
        )
      ).toBe(true);
      stopping = true;
      await tick();
      expect(f.snapshot().actions?.slice(-2)).toMatchObject([
        { state: 'queued', action: { id: repair.id } },
        { state: 'queued', action: { id: 'consumer' } },
      ]);
      duringFinalObservation = Effect.void;
      observation = policyChange
        ? { kind: 'passing', head, checks: ['Build, Lint, and Test'], ignored: [name] }
        : { kind: 'passing', head: advanced, checks: [name, newer] };
      await tick();
      expect(f.snapshot().actions?.find(({ action }) => action.id === repair.id)).toMatchObject({
        state: 'published',
        result: { head: policyChange ? head : advanced },
      });
    } finally {
      await f.runtime.dispose();
    }
  }
);

it.each(['current', 'stale', 'unavailable'] as const)(
  'settles a stopped repair when the final CI observation is %s',
  capabilityTests,
  async (receipt) => {
    const head = 'c'.repeat(40);
    const attempted = 'E2E Tests';
    const finalFailure = 'Container E2E Tests';
    const excluded = 'Optional audit';
    let stoppedAction: string | undefined;
    const released: { id: string; state: ActionRecord['state'] | undefined }[] = [];
    const f = fixture(undefined, {}, undefined, {
      observe: (_, repair) =>
        Effect.gen(function* () {
          if (!repair || repair.id !== stoppedAction)
            return { kind: 'failed' as const, head, checks: [attempted] };
          if (receipt === 'unavailable')
            return yield* Effect.fail(
              new Unavailable({ operation: 'controlled-final-observation', cause: 'offline' })
            );
          if (receipt === 'stale') yield* Effect.promise(() => configure([excluded]));
          return { kind: 'failed' as const, head, checks: [attempted, finalFailure, excluded] };
        }),
      run: (repair) =>
        Effect.sync(() => {
          stoppedAction = repair.id;
          return { kind: 'stopped' as const, attemptedChecks: [attempted] };
        }),
      release: (repair) =>
        Effect.sync(() => {
          const saved = f.snapshot().actions?.find(({ action }) => action.id === repair.id);
          released.push({ id: repair.id, state: saved?.state });
        }),
    });
    const configure = async (ignoredCiChecks: readonly string[]) => {
      const state = f.snapshot();
      expect(
        await f.run((scheduler) =>
          scheduler.configure({
            revision: state.controlsRevision ?? state.revision,
            concurrency: 1,
            allowance: 1,
            paused: false,
            ignoredCiChecks,
          })
        )
      ).toBe('saved');
    };
    try {
      await configure([]);
      f.setIssues([]);
      f.proposeActions([]);
      const state = f.snapshot();
      const revision = state.revision + 1;
      expect(
        await f.runtime.runPromise(
          f.store.save({
            ...state,
            revision,
            actions: [repairSource(head, 'moved', 'main', 'new-base', base, revision)],
          })
        )
      ).toBe(true);

      await f.run((scheduler) => scheduler.tick(base));

      expect(stoppedAction).toBeDefined();
      const actions = f.snapshot().actions ?? [];
      const settled = actions.find(({ action }) => action.id === stoppedAction);
      if (receipt === 'current') {
        expect(settled).toMatchObject({ state: 'failed', attemptedChecks: [attempted] });
        expect(released).toEqual([{ id: stoppedAction, state: 'failed' }]);
      } else {
        expect(settled).toMatchObject({
          state: 'queued',
          failingChecks: receipt === 'stale' ? [attempted, finalFailure] : [attempted],
        });
        expect(released).toEqual([]);
      }
    } finally {
      await f.runtime.dispose();
    }
  }
);

it(
  'retains a failed check on a changed head before worker ownership is verified',
  capabilityTests,
  async () => {
    const head = 'c'.repeat(40);
    const advanced = 'd'.repeat(40);
    const optional = 'Optional audit';
    const required = ['Build, Lint, and Test', 'E2E Tests', 'Container E2E Tests'];
    let observation: Effect.Success<ReturnType<CiRepair['observe']>> = {
      kind: 'failed',
      head,
      checks: [required[1]],
    };
    const f = fixture(undefined, {}, undefined, {
      observe: () => Effect.sync(() => observation),
      run: () => Effect.succeed('pending'),
    });
    const tick = () => f.run((scheduler) => scheduler.tick(base));
    try {
      await f.run((scheduler) =>
        scheduler.configure({ revision: -1, concurrency: 1, allowance: 1, paused: false })
      );
      f.setIssues([]);
      f.proposeActions([]);
      const state = f.snapshot();
      expect(
        await f.runtime.runPromise(
          f.store.save({
            ...state,
            revision: state.revision + 1,
            actions: [repairSource(head, 'moved', 'main', 'new-base', base, state.revision + 1)],
          })
        )
      ).toBe(true);
      await tick();
      await f.runtime.runPromise(
        retainCiFailure(f.store, {
          pr: 42,
          url: 'https://github.com/rafaeltab/wallpaperdb/pull/42',
          head: advanced,
          branch: 'topic',
          target: 'new-base',
          checks: [optional],
        })
      );
      await f.reopen();
      expect(ciFailureEvidence(f.snapshot().actions ?? [])).toContainEqual(
        expect.objectContaining({
          pr: 42,
          head: advanced,
          checks: [optional],
        })
      );
      observation = { kind: 'passing', head: advanced, checks: required };
      await tick();
      expect(f.snapshot().actions?.at(-1)).toMatchObject({ state: 'running' });
      observation = { kind: 'passing', head: advanced, checks: [...required, optional] };
      await tick();
      expect(f.snapshot().actions?.at(-1)).toMatchObject({
        state: 'published',
        result: { head: advanced },
      });
    } finally {
      await f.runtime.dispose();
    }
  }
);

it.each(['passed', 'pending'] as const)(
  'reconciles an owned head published during worker shutdown with %s CI',
  capabilityTests,
  async (initial) => {
    const head = 'c'.repeat(40);
    const advanced = 'd'.repeat(40);
    const failed = 'E2E Tests';
    let publishedHead = head;
    let ci: 'failed' | 'passed' | 'pending' = 'failed';
    const launches: string[] = [];
    const source: RebaseSource = {
      boundary: (_, [boundary]) => Effect.succeed(boundary),
      remoteHead: () => Effect.die('Unexpected remote head read'),
      replay: () => Effect.die('Unexpected replay'),
      retainResolution: () => Effect.die('Unexpected resolution'),
      publish: () => Effect.die('Unexpected publication'),
    };
    const checks: CiRepairChecks = {
      observe: () =>
        Effect.sync(() => {
          if (ci === 'failed')
            return { kind: 'failed' as const, head: publishedHead, checks: [failed] };
          if (ci === 'passed')
            return { kind: 'passing' as const, head: publishedHead, checks: [failed] };
          return {
            kind: 'pending' as const,
            rawFailure: { head: publishedHead, checks: [failed] },
          };
        }),
    };
    const workers: CiRepairWorker = {
      run: (repair, _, { allowLaunch }) =>
        Effect.sync(() => {
          if (!allowLaunch) return 'parked';
          launches.push(repair.head);
          publishedHead = advanced;
          ci = initial;
          return { kind: 'stopped' as const, attemptedChecks: [failed] };
        }),
      ownsHead: (_, __, published) =>
        Effect.succeed(published === advanced ? 'verified' : 'foreign'),
      release: () => Effect.void,
    };
    const runtime = CiRepairLive.pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.succeed(RebaseSource, source),
          Layer.succeed(CiRepairChecks, checks),
          Layer.succeed(CiRepairWorker, workers)
        )
      )
    );
    const repair = await Effect.runPromise(
      Effect.gen(function* () {
        return yield* CiRepair;
      }).pipe(Effect.provide(runtime))
    );
    const f = fixture(undefined, {}, undefined, repair);
    const tick = () => f.run((scheduler) => scheduler.tick(base));
    try {
      await f.run((scheduler) =>
        scheduler.configure({ revision: -1, concurrency: 1, allowance: 1, paused: false })
      );
      f.setIssues([]);
      f.proposeActions([]);
      const state = f.snapshot();
      expect(
        await f.runtime.runPromise(
          f.store.save({
            ...state,
            revision: state.revision + 1,
            actions: [
              repairSource(head, 'moved', 'old-base', 'new-base', base, state.revision + 1),
            ],
          })
        )
      ).toBe(true);
      expect(capacityOccupied(await tick())).toBe(0);
      if (initial === 'pending') {
        expect(f.snapshot().actions?.at(-1)).toMatchObject({
          state: 'queued',
          advancedFailures: [{ head: advanced, checks: [failed], verified: true }],
        });
        await f.reopen();
        ci = 'passed';
        await tick();
      }
      expect(f.snapshot().actions).toMatchObject([
        { state: 'published', result: { head } },
        { state: 'published', action: { head }, result: { head: advanced } },
      ]);
      expect(launches).toEqual([head]);
    } finally {
      await f.runtime.dispose();
    }
  }
);

it.each(['same', 'distinct', 'excluded', 'retargeted'] as const)(
  'reconciles an advanced repair head after restart when the failure is %s',
  capabilityTests,
  async (failure) => {
    const head = 'c'.repeat(40);
    const advanced = 'd'.repeat(40);
    const first = 'E2E Tests';
    const audit = 'Optional audit';
    const second = failure === 'distinct' ? 'Container E2E Tests' : first;
    const ignored = failure === 'excluded' ? [second] : [];
    const passingChecks = ignored.length
      ? ['Build, Lint, and Test', 'Container E2E Tests']
      : [second];
    let currentHead = head;
    let passing = false;
    let restoredTarget = false;
    const assigned = failure === 'retargeted' ? [first, audit] : [first];
    const starts: string[] = [];
    const f = fixture(undefined, {}, undefined, {
      observe: (_, repair, verifyKnownHeadPass) =>
        Effect.sync(() =>
          passing
            ? repair || verifyKnownHeadPass
              ? { kind: 'passing' as const, head: currentHead, checks: passingChecks, ignored }
              : { kind: 'pending' as const }
            : {
                kind: 'failed' as const,
                head: currentHead,
                checks: currentHead === head ? assigned : restoredTarget ? [audit] : [second],
              }
        ),
      run: (repair, comparison) =>
        Effect.sync(() => {
          expect(comparison.head).toBe(repair.head);
          if (repair.head === head && currentHead === advanced)
            return { kind: 'stopped' as const, attemptedChecks: assigned };
          starts.push(repair.head);
          return 'pending';
        }),
    });
    const tick = () => f.run((scheduler) => scheduler.tick(base));
    try {
      await f.run((scheduler) =>
        scheduler.configure({ revision: -1, concurrency: 1, allowance: 1, paused: false })
      );
      f.setIssues([]);
      f.proposeActions([]);
      const state = f.snapshot();
      const sourceRevision = state.revision + 1;
      expect(
        await f.runtime.runPromise(
          f.store.save({
            ...state,
            revision: sourceRevision,
            actions: [repairSource(head, 'moved', 'old-base', 'new-base', base, sourceRevision)],
          })
        )
      ).toBe(true);
      await tick();
      expect(starts).toEqual([head]);
      currentHead = advanced;
      await tick();
      expect(f.snapshot().actions).toMatchObject([
        { state: 'published', result: { head } },
        {
          state: 'failed',
          action: { head },
          advancedFailures: [{ head: advanced, checks: [second] }],
        },
        ...(failure === 'distinct'
          ? [
              {
                state: 'queued',
                action: { kind: 'ci-repair', head: advanced },
                failingChecks: [second],
              },
            ]
          : []),
      ]);
      if (failure === 'retargeted') {
        restoredTarget = true;
        const state = f.snapshot();
        const revision = state.revision + 1;
        expect(
          await f.runtime.runPromise(
            f.store.save({
              ...state,
              revision,
              actions: [
                ...(state.actions ?? []),
                repairSource(advanced, 'retarget', 'new-base', 'next-base', advanced, revision),
              ],
            })
          )
        ).toBe(true);
        await f.reopen();
        await tick();
        expect(f.snapshot().actions?.at(-1)).toMatchObject({
          state: 'running',
          action: { head: advanced, dependsOn: ['retarget'] },
          failingChecks: [audit],
        });
        passing = true;
        await tick();
        expect(f.snapshot().actions?.at(-1)).toMatchObject({ state: 'running' });
        expect(ciFailureEvidence(f.snapshot().actions ?? [])).toContainEqual(
          expect.objectContaining({
            pr: 42,
            head: advanced,
            checks: [audit],
          })
        );
        return;
      }
      await f.reopen();
      await tick();
      expect(starts).toEqual(failure === 'distinct' ? [head, advanced] : [head]);
      if (ignored.length)
        expect(
          await f.run((scheduler) =>
            scheduler.configure({
              revision: f.snapshot().controlsRevision ?? f.snapshot().revision,
              concurrency: 1,
              allowance: 1,
              paused: false,
              ignoredCiChecks: ignored,
            })
          )
        ).toBe('saved');
      passing = true;
      await tick();
      const published = f.snapshot().actions;
      expect(published?.at(-1)).toMatchObject({
        state: 'published',
        action: { id: `repair:42:${advanced}:${sourceRevision}:2`, dependsOn: ['moved'] },
        result: {
          head: advanced,
          passingChecks,
          rebase: { previousHead: head, classification: 'complex' },
        },
      });
      expect(published?.[1]).toMatchObject({ state: 'failed', action: { head } });
      await tick();
      expect(f.snapshot().actions?.map(({ action }) => action.id)).toEqual(
        published?.map(({ action }) => action.id)
      );
      expect(
        ciFailureEvidence(f.snapshot().actions ?? []).filter(({ head }) => head === advanced)
      ).toMatchObject(ignored.length ? [{ pr: 42, head: advanced, checks: [second] }] : []);
    } finally {
      await f.runtime.dispose();
    }
  }
);

it.each([true, false])(
  'restores an intermediate head from a stopped repair only with verified history (verified: %s)',
  capabilityTests,
  async (verified) => {
    const head = 'c'.repeat(40);
    const intermediate = 'd'.repeat(40);
    const terminal = 'e'.repeat(40);
    const attempted = 'E2E Tests';
    const audit = 'Optional audit';
    const live = { branch: 'topic', target: 'new-base', head: intermediate };
    let observation: Effect.Success<ReturnType<CiRepair['observe']>> = {
      kind: 'failed',
      head,
      checks: [attempted],
    };
    const run = vi.fn<CiRepair['run']>(() => Effect.succeed('pending'));
    const f = fixture(undefined, {}, undefined, {
      observe: () => Effect.sync(() => observation),
      run,
    });
    const tick = () => f.run((scheduler) => scheduler.tick(base));
    try {
      await f.run((scheduler) =>
        scheduler.configure({ revision: -1, concurrency: 1, allowance: 1, paused: false })
      );
      f.setIssues([]);
      f.proposeActions([]);
      const state = f.snapshot();
      const publishedRevision = state.revision + 1;
      const source = repairSource(head, 'moved', 'main', live.target, base, publishedRevision);
      const restoredComparison = { pr: 42, url: source.result.url, ...live };
      expect(
        await f.runtime.runPromise(
          f.store.save({ ...state, revision: publishedRevision, actions: [source] })
        )
      ).toBe(true);
      await tick();
      observation = verified
        ? { kind: 'failed', head: intermediate, checks: [audit], workerVerified: true }
        : { kind: 'pending', rawFailure: { head: intermediate, checks: [audit] } };
      await tick();
      observation = { kind: 'failed', head: terminal, checks: [attempted], workerVerified: true };
      run.mockImplementationOnce(() =>
        Effect.succeed({ kind: 'stopped', attemptedChecks: [attempted] })
      );
      await tick();
      const settled = f.snapshot().actions ?? [];
      expect(settled.slice(1)).toMatchObject([
        {
          state: 'failed',
          action: { head, dependsOn: ['moved'] },
          attemptedChecks: [attempted],
          failedHead: terminal,
          advancedFailures: [
            { head: intermediate, checks: [audit], verified },
            { head: terminal, checks: [attempted], verified: true },
          ],
        },
      ]);
      const auditEvidence = ciFailureEvidence(settled).find(({ head }) => head === intermediate);
      expect(auditEvidence).toMatchObject({ pr: 42, head: intermediate, checks: [audit] });

      await f.reopen();
      run.mockClear();
      expect(currentCiRepairComparisons(f.snapshot().actions ?? [])).toMatchObject([
        { ...restoredComparison, head: terminal },
      ]);
      observation = { kind: 'superseded', live };
      await tick();

      const plan = f.snapshot().actions ?? [];
      expect(currentCiRepairComparisons(plan)).toMatchObject([
        { ...restoredComparison, head: verified ? intermediate : terminal },
      ]);
      expect(ciFailureEvidence(plan)).toContainEqual(auditEvidence);
      expect(run).not.toHaveBeenCalled();
      const repair = {
        id: `repair:42:${intermediate}:${publishedRevision}:2`,
        kind: 'ci-repair',
        dependsOn: ['moved'],
        reason: 'Applicable CI failed after a managed rebase',
        pr: 42,
        head: intermediate,
      };
      const queued = { state: 'queued', action: repair, failingChecks: [audit] };
      expect(plan).toMatchObject([
        { state: 'published', action: { id: 'moved' } },
        { state: 'failed', action: { head, dependsOn: ['moved'] } },
        ...(verified ? [queued] : []),
      ]);
      if (!verified) return;

      observation = { kind: 'pending', comparisonOpen: true };
      await tick();
      expect(f.snapshot().actions?.slice(2)).toMatchObject([queued]);
      expect(run).not.toHaveBeenCalled();

      observation = { kind: 'failed', head: intermediate, checks: [audit] };
      await tick();
      expect(f.snapshot().actions?.slice(2)).toMatchObject([{ ...queued, state: 'running' }]);
      expect(run).toHaveBeenCalledExactlyOnceWith(
        repair,
        expect.objectContaining(restoredComparison),
        expect.objectContaining({ allowLaunch: true })
      );
    } finally {
      await f.runtime.dispose();
    }
  }
);

it(
  'recognizes each verified repair head after restart when the PR returns to an earlier head',
  capabilityTests,
  async () => {
    const head = 'c'.repeat(40);
    const earlier = 'd'.repeat(40);
    const later = 'e'.repeat(40);
    const first = 'E2E Tests';
    const second = 'Container E2E Tests';
    const third = 'Build, Lint, and Test';
    let currentHead = head;
    let passing = false;
    const started = new Set<string>();
    const f = fixture(undefined, {}, undefined, {
      observe: (comparison, active) =>
        Effect.sync(() => {
          if (!active && comparison.head !== currentHead)
            return {
              kind: 'superseded' as const,
              live: { head: currentHead, branch: comparison.branch, target: comparison.target },
            };
          if (passing) return { kind: 'passing' as const, head: currentHead, checks: [third] };
          const check = currentHead === head ? first : currentHead === earlier ? second : third;
          return { kind: 'failed' as const, head: currentHead, checks: [check] };
        }),
      run: (repair) =>
        Effect.sync(() => {
          started.add(repair.head);
          return 'pending';
        }),
    });
    const tick = () => f.run((scheduler) => scheduler.tick(base));
    try {
      await f.run((scheduler) =>
        scheduler.configure({ revision: -1, concurrency: 1, allowance: 1, paused: false })
      );
      f.setIssues([]);
      f.proposeActions([]);
      const state = f.snapshot();
      expect(
        await f.runtime.runPromise(
          f.store.save({
            ...state,
            revision: state.revision + 1,
            actions: [repairSource(head, 'moved', 'main', 'new-base', base, state.revision + 1)],
          })
        )
      ).toBe(true);
      await tick();
      currentHead = earlier;
      await tick();
      currentHead = later;
      await tick();
      passing = true;
      await tick();
      expect(f.snapshot().actions?.at(-1)).toMatchObject({
        state: 'published',
        result: { head: later },
        advancedFailures: [
          { head: earlier, checks: [second] },
          { head: later, checks: [third] },
        ],
      });
      await f.reopen();
      expect(ciFailureEvidence(f.snapshot().actions ?? [])).toContainEqual(
        expect.objectContaining({
          pr: 42,
          head: earlier,
          checks: [second],
        })
      );
      currentHead = earlier;
      passing = false;
      await tick();
      await tick();
      expect(f.snapshot().actions?.at(-1)).toMatchObject({
        state: 'running',
        action: { head: earlier, dependsOn: ['moved'] },
        failingChecks: [second],
      });
      expect([...started]).toEqual([head, earlier]);
    } finally {
      await f.runtime.dispose();
    }
  }
);

it.each(['same check', 'distinct check', 'changed policy', 'advanced head'] as const)(
  'rechecks a delayed passing CI observation after new evidence for %s',
  capabilityTests,
  async (kind) => {
    const head = 'c'.repeat(40);
    const first = 'E2E Tests';
    const advanced = kind === 'advanced head';
    const changedHead = advanced ? 'd'.repeat(40) : head;
    const newer = kind === 'distinct check' || advanced ? 'Container E2E Tests' : first;
    let observedHead = head;
    let ci: 'red' | 'stale-green' | 'pending' = 'red';
    let duringPass: Effect.Effect<void, Unavailable> = Effect.void;
    const f = fixture(undefined, {}, undefined, {
      observe: (_, repair, verifyKnownHeadPass) =>
        Effect.gen(function* () {
          if (ci === 'red') return { kind: 'failed' as const, head: observedHead, checks: [first] };
          if (ci === 'stale-green' && ((advanced && repair) || (!repair && verifyKnownHeadPass))) {
            yield* duringPass;
            return { kind: 'passing' as const, head: changedHead, checks: [newer] };
          }
          return { kind: 'pending' as const };
        }),
      run: () =>
        Effect.succeed(
          advanced ? 'pending' : { kind: 'stopped' as const, attemptedChecks: [first] }
        ),
    });
    const tick = () => f.run((scheduler) => scheduler.tick(base));
    const configure = async (ignoredCiChecks: readonly string[]) => {
      const state = f.snapshot();
      expect(
        await f.run((scheduler) =>
          scheduler.configure({
            revision: state.controlsRevision ?? state.revision,
            concurrency: 1,
            allowance: 1,
            paused: false,
            ignoredCiChecks,
          })
        )
      ).toBe('saved');
    };
    duringPass =
      kind === 'changed policy'
        ? Effect.promise(() => configure([]))
        : retainCiFailure(f.store, {
            pr: 42,
            url: 'https://github.com/rafaeltab/wallpaperdb/pull/42',
            head: changedHead,
            branch: 'topic',
            target: 'new-base',
            checks: [newer],
          }).pipe(Effect.asVoid);
    try {
      await f.run((scheduler) =>
        scheduler.configure({ revision: -1, concurrency: 1, allowance: 1, paused: false })
      );
      f.setIssues([]);
      f.proposeActions([]);
      const state = f.snapshot();
      expect(
        await f.runtime.runPromise(
          f.store.save({
            ...state,
            revision: state.revision + 1,
            actions: [
              repairSource(head, 'moved', 'old-base', 'new-base', base, state.revision + 1),
            ],
          })
        )
      ).toBe(true);
      await tick();
      if (advanced) {
        observedHead = changedHead;
        await tick();
        expect(f.snapshot().actions?.at(-1)).toMatchObject({
          state: 'running',
          advancedFailures: [{ head: changedHead }],
        });
      } else {
        expect(f.snapshot().actions?.at(-1)).toMatchObject({ state: 'failed' });
      }
      if (kind === 'changed policy') await configure([first]);
      ci = 'stale-green';
      await tick();
      ci = 'pending';
      await tick();
      const plan = f.snapshot().actions ?? [];
      expect(plan.filter(({ state }) => state === 'published')).toHaveLength(1);
      expect(plan.at(-1)).toMatchObject({
        state: advanced ? 'running' : kind === 'distinct check' ? 'queued' : 'failed',
      });
      expect(ciFailureEvidence(plan)).toContainEqual(
        expect.objectContaining({
          pr: 42,
          head: changedHead,
          checks: advanced ? [first, newer] : [newer],
        })
      );
    } finally {
      await f.runtime.dispose();
    }
  }
);
