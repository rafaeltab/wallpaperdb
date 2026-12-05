import { CiRepair } from './contract.js';
import type { ActionRecord } from './action-contract.js';
import { reconcileCiRepairs } from './ci-repair.js';
import { actionRunner } from './action-runner.js';
import {
  filterRebasedCiWait,
  hasRebaseInputs,
  isImplementation,
  publishedRebases,
} from './action-plan.js';
import { ManagedRebase } from '../rebase/index.js';
import { actionScheduler, type ObserveRecoveries } from './action-scheduler.js';
import { Deferred, Effect, type Exit, Layer, Option, Semaphore, Random } from 'effect';
import {
  Issues,
  Time,
  Unavailable,
  ExecutionConfiguration,
  supportsExecutionSettings,
  eligible,
  type Start,
  type Retry,
  type Job,
  type Status,
  type ObserveAdmission,
} from '../job/index.js';
import {
  StartupPermissions,
  Plan,
  IPlanner,
  PlanningSource,
  PlanningDiscovery,
  ScheduleStore,
  ScheduleObservations,
  JobPool,
  Scheduler,
  type ScheduleState,
  type ScheduleStatus,
  type PlanningInput,
  type PlanningIssue,
  type ResumeClaim,
  type ExecutionCycle,
} from './contract.js';
import { locallyBlocked, planningInputIdentity, requirementsIdentity } from './implementation.js';
import { PlanningSafety } from './safety-contract.js';
const maxIgnoredCiChecksBytes = 16 * 1024;
const limit = (value: number) => Number.isSafeInteger(value) && (value === -1 || value > 0);
const active = (job: Status) => holdsSlot(job, false) && job.kind === 'job';
export function holdsSlot(job: Status, resuming: boolean): boolean {
  if (job.kind === 'empty') return true;
  if (finished(job)) return false;
  return job.delivery?.active !== false || resuming;
}
const slots = (state: ScheduleState, jobs: readonly Status[]) => {
  const repairing = new Set(
    (state.actions ?? []).flatMap(({ action, state }) =>
      action.kind === 'ci-repair' && (state === 'queued' || state === 'running')
        ? [`${action.pr}:${action.head}`]
        : []
    )
  );
  return jobs.filter((job, index) => {
    const resuming = (state.resuming ?? []).some(
      (claim) => claim.issue === state.admissions[index]?.issue
    );
    if (job.kind === 'job' && job.delivery?.activity === 'waiting-for-ci' && !resuming) {
      const current = job.delivery.pr;
      if (current?.kind === 'found' && repairing.has(`${current.number}:${current.commit}`))
        return false;
    }
    return holdsSlot(job, resuming);
  }).length;
};
const recoverySlots = (snapshot: ScheduleStatus) =>
  (snapshot.state.actions?.filter(
    (entry) =>
      entry.repairSlot ||
      (entry.state === 'running' && (entry.conflictSlot || entry.action.kind === 'ci-repair'))
  ).length ?? 0) +
  new Set([
    ...(snapshot.recoveries ?? [])
      .filter((item) => item.active !== false)
      .map((item) => item.issue),
    ...(snapshot.state.recovering ?? []),
  ]).size;
const batchSlots = (state: ScheduleState) =>
  (state.cycle?.selected ?? []).filter(
    (selection) => !state.admissions.some((admission) => admission.issue === selection.issue)
  ).length;
const available = (snapshot: ScheduleStatus, reservedSelections = 0) => {
  const { state, jobs } = snapshot;
  return (
    !state.paused &&
    (state.allowance === -1 || state.admissions.length + reservedSelections < state.allowance) &&
    (state.concurrency === -1 ||
      slots(state, jobs) + recoverySlots(snapshot) + reservedSelections < state.concurrency)
  );
};
export const SchedulerLive = Layer.effect(
  Scheduler,
  Effect.gen(function* () {
    const store = yield* ScheduleStore;
    const observations = Option.getOrUndefined(yield* Effect.serviceOption(ScheduleObservations));
    const pool = yield* JobPool;
    const plan = yield* Plan;
    const planner = Option.getOrUndefined(yield* Effect.serviceOption(IPlanner));
    const issues = yield* Issues;
    const managedRebase = Option.getOrUndefined(yield* Effect.serviceOption(ManagedRebase));
    const repair = Option.getOrUndefined(yield* Effect.serviceOption(CiRepair));
    const runner = actionRunner(issues, pool, managedRebase, repair);
    const source = yield* PlanningSource;
    const discovery = Option.getOrUndefined(yield* Effect.serviceOption(PlanningDiscovery));
    const time = yield* Time;
    const planningSafety = yield* PlanningSafety;
    const executionConfiguration = Option.getOrUndefined(
      yield* Effect.serviceOption(ExecutionConfiguration)
    );
    const permissions = Option.getOrUndefined(yield* Effect.serviceOption(StartupPermissions));
    const writers = yield* Semaphore.make(1);
    const recoveryObservations = yield* Semaphore.make(1);
    let lastInput: string | undefined;

    const observe = (
      state: ScheduleState,
      observeAdmission?: ObserveAdmission
    ): Effect.Effect<ScheduleStatus, import('../job/index.js').Unavailable> =>
      Effect.gen(function* () {
        const jobs: Status[] = [];
        for (const admission of state.admissions) {
          const job = yield* pool.job(admission.issue);
          const read = job.status();
          const current = yield* observeAdmission?.(admission, read) ?? read;
          jobs.push(current);
        }
        const abandoned = jobs.flatMap((job, index) =>
          job.kind === 'job' &&
          job.delivery?.handbackRevision !== undefined &&
          job.delivery?.activity === 'dependency-handback'
            ? [{ jobId: job.intent.id, admission: state.admissions[index] ?? job.intent }]
            : []
        );
        if (abandoned.length) {
          const removed = new Set(abandoned.map((item) => item.admission.issue));
          const next = {
            ...state,
            revision: state.revision + 1,
            admissions: state.admissions.filter((item) => !removed.has(item.issue)),
            released: [...(state.released ?? []), ...abandoned],
            resuming: state.resuming?.filter((item) => !removed.has(item.issue)),
            cycle: undefined,
          };
          const guards = jobs.flatMap((job) =>
            job.kind === 'job' &&
            job.delivery?.activity === 'dependency-handback' &&
            job.delivery?.handbackRevision !== undefined
              ? [
                  {
                    issue: job.intent.issue,
                    generation: job.intent.generation,
                    jobId: job.intent.id,
                    controlRevision: job.delivery.handbackRevision,
                  },
                ]
              : []
          );
          if (yield* store.save(next, guards)) return yield* observe(next, observeAdmission);
          return yield* observe(yield* store.read(), observeAdmission);
        }
        const remaining = (state.resuming ?? []).filter((claim) => !recoveredResume(claim, jobs));
        if (remaining.length !== state.resuming?.length && state.resuming) {
          const next = { ...state, revision: state.revision + 1, resuming: remaining };
          if (yield* store.save(next)) return { state: next, jobs };
          return yield* observe(yield* store.read());
        }
        return { state, jobs };
      });
    const retainedStatus = (): Effect.Effect<ScheduleStatus, Unavailable> =>
      observations?.retained?.() ?? Effect.map(store.read(), (state) => ({ state, jobs: [] }));
    const status = (observeAdmission?: ObserveAdmission, observeRecoveries?: ObserveRecoveries) =>
      permissions?.automationBlocked
        ? retainedStatus()
        : Effect.gen(function* () {
            const snapshot = yield* observe(yield* store.read(), observeAdmission);
            const read = issues.recoveries?.() ?? Effect.succeed([]);
            const recoveries = yield* observeRecoveries?.(read) ?? read;
            const remaining = snapshot.state.recovering?.filter(
              (number) => !recoveries.some((item) => item.issue === number && item.active !== false)
            );
            if (remaining && remaining.length !== snapshot.state.recovering?.length) {
              const next = {
                ...snapshot.state,
                revision: snapshot.state.revision + 1,
                recovering: remaining,
              };
              if (yield* store.save(next)) return { ...snapshot, state: next, recoveries };
            }
            return { ...snapshot, recoveries };
          }).pipe(Effect.tap((snapshot) => observations?.publish(snapshot) ?? Effect.void));
    const rejectsManualStart = (command: Start) =>
      permissions?.automationBlocked ||
      command.actionId !== undefined ||
      command.basePullRequest !== undefined ||
      !validStart(command);
    const reserve = (command: Start, snapshot: ScheduleStatus) =>
      Effect.gen(function* () {
        const { state } = snapshot;
        if (state.admissions.some((a) => a.issue === command.issue)) return false;
        const action = command.actionId
          ? state.actions?.find(
              (record) =>
                record.action.id === command.actionId &&
                isImplementation(record.action) &&
                record.action.issue === command.issue
            )
          : undefined;
        if (command.actionId && action?.state !== 'queued') return false;
        // Empty reserved jobs still occupy capacity until reconciled. Never release an uncertain launch.
        if (!available(snapshot, action ? batchSlots(state) : 0)) return false;
        return yield* store.save(withAdmission(state, command, action));
      });
    const startRetained = (job: Job, admission: Start) =>
      Effect.gen(function* () {
        const result = yield* job.start(admission);
        if (result.kind !== 'rejected') return result;
        // A rejected managed-base selection can use a fresh comparison.
        // Ordinary retained reservations keep their existing recovery path.
        for (;;) {
          const state = yield* store.read();
          const current = state.admissions.find((candidate) => candidate.issue === admission.issue);
          if (
            !current ||
            current.actionId !== undefined ||
            current.generation !== admission.generation ||
            current.base !== admission.base ||
            current.prBase !== admission.prBase ||
            current.selectionBase !== admission.selectionBase ||
            !publishedRebases(state.actions ?? []).some(
              (rebase) =>
                rebase.branch === current.prBase &&
                (rebase.head === current.base || rebase.previousHead === current.base)
            )
          )
            return result;
          if (
            yield* store.save({
              ...state,
              revision: state.revision + 1,
              admissions: state.admissions.filter((candidate) => candidate !== current),
            })
          )
            return result;
        }
      });
    const admitRecovery = (
      issue: number,
      continuation?: import('../job/index.js').ContinuationReceipt
    ) =>
      Effect.gen(function* () {
        const snapshot = yield* status();
        if (continuation) return yield* reserveContinuation(issue, continuation, snapshot);
        const recoveries = snapshot.recoveries ?? [];
        if (recoveries.some((item) => item.issue === issue && item.active !== false)) return true;
        if (snapshot.state.recovering?.includes(issue)) return true;
        if (snapshot.state.cycle && snapshot.state.cycle.selected === undefined) return false;
        if (
          snapshot.state.concurrency !== -1 &&
          slots(snapshot.state, snapshot.jobs) +
            recoverySlots(snapshot) +
            batchSlots(snapshot.state) >=
            snapshot.state.concurrency
        )
          return false;
        return yield* store.save({
          ...snapshot.state,
          revision: snapshot.state.revision + 1,
          recovering: [...(snapshot.state.recovering ?? []), issue],
        });
      }).pipe(
        // Job.status can reconcile the same repair that requested capacity.
        // A nested query must defer, never wait on its own observation or send.
        recoveryObservations.withPermitsIfAvailable(1),
        Effect.map(Option.getOrElse(() => false))
      );
    const reserveContinuation = (
      issue: number,
      receipt: import('../job/index.js').ContinuationReceipt,
      snapshot: ScheduleStatus
    ) =>
      Effect.gen(function* () {
        const target = snapshot.jobs.find(
          (job) => job.kind === 'job' && job.intent.issue === issue
        );
        if (
          !continuationMatches(target, receipt) ||
          (snapshot.state.cycle && snapshot.state.cycle.selected === undefined)
        )
          return false;
        const claim: ResumeClaim = {
          issue,
          index: receipt.index,
          questionId: `continuation:${JSON.stringify(receipt)}`,
          run: receipt.run,
        };
        const prior = snapshot.state.resuming?.find((value) => value.issue === issue);
        if (prior) return sameResume(prior, claim);
        if (!continuationCapacity(snapshot, batchSlots(snapshot.state))) return false;
        return yield* store.save({
          ...snapshot.state,
          revision: snapshot.state.revision + 1,
          resuming: [...(snapshot.state.resuming ?? []), claim],
        });
      });
    const reconcile = () =>
      Effect.gen(function* () {
        yield* issues.reconcile?.(admitRecovery) ?? Effect.void;
        const state = yield* store.read();
        for (const admission of state.admissions) {
          if (admission.actionId) continue;
          const job = yield* pool.job(admission.issue);
          const current = yield* withReceiptDispatch((observe) => {
            const read = job.status();
            return observe?.(admission, read) ?? read;
          });
          if (current.kind === 'empty') yield* startRetained(job, admission);
        }
      });
    const advanceActions = actionScheduler({
      store,
      runner,
      observeJob: (admission) => Effect.flatMap(pool.job(admission.issue), (job) => job.status()),
      reserve,
      hasCapacity: (snapshot) => available(snapshot, batchSlots(snapshot.state)),
      hasRecoveryCapacity: (snapshot) => continuationCapacity(snapshot, batchSlots(snapshot.state)),
      readActiveRecoveries: () => issues.recoveries?.() ?? Effect.succeed([]),
    });
    const withReceiptDispatch = <A>(
      work: (
        observeAdmission?: ObserveAdmission,
        observeRecoveries?: ObserveRecoveries
      ) => Effect.Effect<A, Unavailable>
    ) =>
      Effect.gen(function* () {
        const state = yield* store.read();
        if (
          !state.actions?.some(
            ({ action, state }) => action.kind === 'rebase' && state === 'queued'
          )
        )
          return yield* work();
        const result = yield* Deferred.make<Exit.Exit<A, Unavailable>>();
        yield* advanceActions(
          { state, jobs: [] },
          {
            kind: 'receipts',
            readRecoveries: issues.recoveries?.() ?? Effect.succeed([]),
            observe: (observeAdmission, observeRecoveries) =>
              Effect.exit(work(observeAdmission, observeRecoveries)).pipe(
                Effect.flatMap((outcome) => Deferred.succeed(result, outcome)),
                Effect.asVoid
              ),
          }
        );
        return yield* yield* Deferred.await(result);
      });
    const currentStatus = (observed: ScheduleStatus) =>
      Effect.map(
        store.read(),
        (state): ScheduleStatus => ({
          ...observed,
          state,
          jobs: state.admissions.map((admission) => {
            const index = observed.state.admissions.findIndex(
              (previous) =>
                previous.issue === admission.issue &&
                previous.actionId === admission.actionId &&
                previous.generation === admission.generation
            );
            return observed.jobs[index] ?? { kind: 'empty' };
          }),
        })
      );
    const commandJob = (id: string) =>
      Effect.gen(function* () {
        if (permissions?.automationBlocked) {
          const snapshot = yield* retainedStatus();
          const job = snapshot.jobs.find((value) => value.kind === 'job' && value.intent.id === id);
          return job?.kind === 'job' ? yield* pool.job(job.intent.issue) : null;
        }
        for (const admission of (yield* store.read()).admissions) {
          const job = yield* pool.job(admission.issue);
          const value = yield* job.status();
          if (value.kind === 'job' && value.intent.id === id) return job;
        }
        return null;
      });
    const saveCycle = (
      state: ScheduleState,
      cycle: ExecutionCycle | undefined,
      readStatus = status
    ) =>
      Effect.gen(function* () {
        const saved = yield* store.save({
          ...state,
          controlsRevision: state.controlsRevision ?? state.revision,
          revision: state.revision + 1,
          cycle,
        });
        if (saved) yield* readStatus();
        return saved;
      });
    const replan = (state: ScheduleState, readStatus = status) =>
      Effect.gen(function* () {
        const startedAt = yield* time.now();
        return yield* saveCycle(
          state,
          {
            requestId: `cycle-${startedAt}-${yield* Random.nextInt}`,
            startedAt,
            concurrency: state.concurrency,
            allowance: state.allowance,
          },
          readStatus
        );
      });
    const selectedPreparation = (cycle: ExecutionCycle) => (_issue: number) =>
      Effect.map(
        store.read(),
        (state) =>
          !state.paused &&
          state.cycle?.requestId === cycle.requestId &&
          state.concurrency === cycle.concurrency &&
          state.allowance === cycle.allowance &&
          batchSlots(state) > 0
      );
    const pinSelectionBase = (
      state: ScheduleState,
      requestId: string,
      issue: number,
      selectionBase: string | undefined,
      readStatus: () => Effect.Effect<ScheduleStatus, Unavailable>
    ) =>
      Effect.gen(function* () {
        if (!selectionBase)
          return yield* Effect.fail(
            new Unavailable({ operation: 'selection-base-missing', cause: issue })
          );
        if (state.cycle?.requestId !== requestId) return undefined;
        const saved = yield* saveCycle(
          state,
          {
            ...state.cycle,
            bases: [...(state.cycle.bases ?? []), { issue, base: selectionBase }],
          },
          readStatus
        );
        return saved ? selectionBase : undefined;
      });
    const startPreparedSelection = (
      selection: NonNullable<ExecutionCycle['selected']>[number],
      selectionBase: string,
      inspected: Effect.Success<ReturnType<Issues['inspect']>>,
      snapshot: ScheduleStatus
    ) =>
      Effect.gen(function* () {
        if (!inspected.prerequisite)
          return yield* Effect.fail(
            new Unavailable({ operation: 'selection-comparison-missing', cause: selection.issue })
          );
        const command: Start = {
          issue: selection.issue,
          includeCodeFromIssues: selection.includeCodeFromIssues,
          selectionBase,
          base: inspected.prerequisite.base,
          prBase: inspected.prerequisite.prBase,
          prerequisiteEvidence: inspected.prerequisite.evidence,
          context: '',
        };
        if (!(yield* reserve(command, snapshot))) return false;
        const admission = (yield* store.read()).admissions.find(
          (item) => item.issue === command.issue
        );
        if (!admission) return false;
        const result = yield* startRetained(yield* pool.job(selection.issue), admission);
        if (result.kind === 'occupied')
          yield* Effect.logWarning(
            'Reserved admission did not report a new started job; retained for reconciliation',
            { issue: selection.issue, result: result.kind }
          );
        return true;
      });
    const readDispatchStatus = () =>
      Effect.gen(function* () {
        for (;;) {
          const observed = yield* withReceiptDispatch(status);
          // Keep capacity evidence tied to the revision that the reserve will compare.
          if ((yield* store.read()).revision === observed.state.revision) return observed;
        }
      });
    const dispatchCycleOpen = (
      cycle: ExecutionCycle,
      state: ScheduleState
    ): state is ScheduleState & { cycle: ExecutionCycle } =>
      !state.paused && state.cycle?.requestId === cycle.requestId;
    const dispatchControlsMatch = (cycle: ExecutionCycle, state: ScheduleState) =>
      state.concurrency === cycle.concurrency && state.allowance === cycle.allowance;
    type AcceptedSelection = NonNullable<ExecutionCycle['selected']>[number];
    type SelectionInspection = {
      inspected: Effect.Success<ReturnType<Issues['inspect']>>;
      snapshot: ScheduleStatus;
    };
    const retainedSelectionBase = (cycle: ExecutionCycle, issue: number) =>
      cycle.bases?.find((item) => item.issue === issue)?.base;
    const selectionStillEligible = (
      selection: AcceptedSelection,
      { inspected, snapshot }: SelectionInspection
    ) =>
      eligible({
        ...inspected,
        blockersReady: inspected.blockersReady || !!inspected.joinRequired,
      }) &&
      !locallyBlocked(
        selection.includeCodeFromIssues,
        prerequisiteJobs(inspected, snapshot, selection.includeCodeFromIssues)
      );
    const inspectSelection = (
      cycle: ExecutionCycle,
      selection: AcceptedSelection,
      initial: ScheduleStatus,
      selectionBase: string | undefined
    ) =>
      Effect.gen(function* () {
        let snapshot = initial;
        while (
          dispatchCycleOpen(cycle, snapshot.state) &&
          dispatchControlsMatch(cycle, snapshot.state)
        ) {
          const inspected = yield* withReceiptDispatch(() =>
            issues.inspect(selection.issue, {
              includeCodeFromIssues: selection.includeCodeFromIssues,
              selectionBase,
            })
          );
          if ((yield* store.read()).revision === snapshot.state.revision)
            return { inspected, snapshot };
          snapshot = yield* readDispatchStatus();
        }
        return undefined;
      });
    const prepareSelection = (
      cycle: ExecutionCycle,
      selection: AcceptedSelection,
      checked: SelectionInspection,
      selectionBase: string | undefined
    ) =>
      Effect.gen(function* () {
        const { inspected, snapshot } = checked;
        if (!selectionStillEligible(selection, checked)) {
          yield* Effect.logWarning(
            'Accepted selection is no longer executable; gather and replan',
            { issue: selection.issue, reason: inspected.blockedReason }
          );
          yield* replan(snapshot.state, readDispatchStatus);
          return undefined;
        }
        const pinnedBase =
          selectionBase ||
          (yield* pinSelectionBase(
            snapshot.state,
            cycle.requestId,
            selection.issue,
            inspected.selectionBase,
            readDispatchStatus
          ));
        if (!pinnedBase) return undefined;
        // A pin can advance the revision without replacing the evidence from the original read.
        if (!inspected.joinRequired) return { checked, pinnedBase };

        yield* issues.prepare?.(selection.issue, selectedPreparation(cycle), {
          includeCodeFromIssues: selection.includeCodeFromIssues,
          selectionBase: pinnedBase,
        }) ?? Effect.void;
        const refreshed = yield* readDispatchStatus();
        const prepared = yield* inspectSelection(cycle, selection, refreshed, pinnedBase);
        return prepared ? { checked: prepared, pinnedBase } : undefined;
      });
    const selectionCanDispatch = (
      selection: AcceptedSelection,
      { inspected, snapshot }: SelectionInspection
    ) =>
      dispatchable(
        inspected,
        prerequisiteJobs(inspected, snapshot, selection.includeCodeFromIssues),
        selection.includeCodeFromIssues
      );
    const startRevalidatedSelection = (
      cycle: ExecutionCycle,
      selection: AcceptedSelection,
      prepared: SelectionInspection,
      pinnedBase: string
    ) =>
      Effect.gen(function* () {
        // Retain blocked preparation for retry while independent selections can proceed.
        if (!selectionCanDispatch(selection, prepared)) return 'next' as const;
        const snapshot = yield* readDispatchStatus();
        if (!dispatchCycleOpen(cycle, snapshot.state)) return 'stop' as const;
        const current =
          snapshot.state.revision === prepared.snapshot.state.revision
            ? { inspected: prepared.inspected, snapshot }
            : yield* inspectSelection(cycle, selection, snapshot, pinnedBase);
        if (!current) return 'stop' as const;
        if (!selectionCanDispatch(selection, current)) return 'next' as const;
        return (yield* startPreparedSelection(
          selection,
          pinnedBase,
          current.inspected,
          current.snapshot
        ))
          ? ('next' as const)
          : ('stop' as const);
      });
    const alreadyAdmitted = (state: ScheduleState, issue: number) =>
      state.admissions.some((admission) => admission.issue === issue);
    const dispatchSelection = (cycle: ExecutionCycle, selection: AcceptedSelection) =>
      Effect.gen(function* () {
        const snapshot = yield* readDispatchStatus();
        if (!dispatchCycleOpen(cycle, snapshot.state)) return 'stop' as const;
        if (alreadyAdmitted(snapshot.state, selection.issue)) return 'next' as const;
        if (!dispatchControlsMatch(cycle, snapshot.state)) {
          yield* Effect.logWarning(
            'Accepted selection invalidated by controls; gather and replan',
            { requestId: cycle.requestId, issue: selection.issue }
          );
          yield* replan(snapshot.state, readDispatchStatus);
          return 'stop' as const;
        }
        const selectionBase = retainedSelectionBase(snapshot.state.cycle, selection.issue);
        const checked = yield* inspectSelection(cycle, selection, snapshot, selectionBase);
        if (!checked) return 'stop' as const;
        if (alreadyAdmitted(checked.snapshot.state, selection.issue)) return 'next' as const;
        const prepared = yield* prepareSelection(cycle, selection, checked, selectionBase);
        if (!prepared) return 'stop' as const;
        return yield* startRevalidatedSelection(
          cycle,
          selection,
          prepared.checked,
          prepared.pinnedBase
        );
      });
    const dispatch = (cycle: ExecutionCycle) =>
      Effect.gen(function* () {
        for (const selection of cycle.selected ?? []) {
          if ((yield* dispatchSelection(cycle, selection)) === 'stop') return;
        }
        const state = yield* store.read();
        if (
          state.cycle?.requestId === cycle.requestId &&
          (cycle.selected ?? []).every((item) => alreadyAdmitted(state, item.issue))
        )
          yield* saveCycle(state, undefined, readDispatchStatus);
      });
    type ReadScheduleStatus = () => ReturnType<typeof status>;
    const recoverAcceptedCycle = (
      cycle: ExecutionCycle,
      snapshot: ScheduleStatus,
      readStatus: ReadScheduleStatus
    ) =>
      Effect.gen(function* () {
        if (cycle.modelAttemptId) yield* planningSafety.accepted(cycle.modelAttemptId);
        if (cycle.selected?.length) return { kind: 'dispatch-legacy' as const, cycle };
        const input = yield* source.read();
        if (
          requirementsIdentity(input, []) === cycle.scope &&
          dispatchControlsMatch(cycle, snapshot.state)
        ) {
          lastInput = planningInputIdentity({
            ...input,
            actionPlan: snapshot.state.actions,
            scheduleRevision: undefined,
          });
          yield* saveCycle(snapshot.state, undefined, readStatus);
          return { kind: 'done' as const, snapshot: yield* readStatus() };
        }
        if (!(yield* saveCycle(snapshot.state, undefined, readStatus)))
          return { kind: 'done' as const, snapshot: yield* readStatus() };
        return { kind: 'continue' as const, snapshot: yield* readStatus() };
      });
    const canPlanFromInput = (input: PlanningInput, snapshot: ScheduleStatus) =>
      (available(snapshot) && hasFrontier(input, snapshot.state)) ||
      (managedRebase && hasRebaseInputs({ ...input, actionPlan: snapshot.state.actions }));
    const reservePlanningCycle = (snapshot: ScheduleStatus, readStatus: ReadScheduleStatus) =>
      Effect.gen(function* () {
        const gatheredAt = yield* time.now();
        const input = yield* discovery?.poll() ?? source.poll?.() ?? source.read();
        if (!input || !canPlanFromInput(input, snapshot))
          return { kind: 'done' as const, snapshot };
        const signature = planningInputIdentity({
          ...input,
          actionPlan: snapshot.state.actions,
          scheduleRevision: undefined,
        });
        if (signature === lastInput) return { kind: 'done' as const, snapshot };
        const cycle = {
          requestId: `cycle-${yield* time.now()}-${yield* Random.nextInt}`,
          startedAt: gatheredAt,
          concurrency: snapshot.state.concurrency,
          allowance: snapshot.state.allowance,
        };
        if (!(yield* saveCycle(snapshot.state, cycle, readStatus)))
          return { kind: 'done' as const, snapshot: yield* readStatus() };
        // Only the cycle reservation changed this revision. Preserve the gathered
        // requirements and controls; post-model discovery still verifies them.
        const gathered = { ...input, scheduleRevision: snapshot.state.revision + 1 };
        return { kind: 'continue' as const, cycle, gathered };
      });
    const maximumPlanningSelections = (snapshot: ScheduleStatus) => {
      const { state, jobs } = snapshot;
      const free = Math.min(
        state.concurrency === -1
          ? Infinity
          : state.concurrency - slots(state, jobs) - recoverySlots(snapshot),
        state.allowance === -1 ? Infinity : state.allowance - state.admissions.length
      );
      return Number.isFinite(free) ? Math.max(0, free) : undefined;
    };
    const clearRetiredPlanningCycle = (cycle: ExecutionCycle, readStatus: ReadScheduleStatus) =>
      Effect.gen(function* () {
        const ownership = planner ? yield* planner.ownership(false, cycle.requestId) : undefined;
        if (!ownership?.retired) return;
        const state = yield* store.read();
        if (state.cycle?.requestId === cycle.requestId)
          yield* saveCycle(state, undefined, readStatus);
      });
    const previewPlanningCycle = (
      snapshot: ScheduleStatus,
      cycle: ExecutionCycle,
      gathered: PlanningInput | undefined,
      readStatus: ReadScheduleStatus
    ) =>
      plan
        .preview({
          input: gathered,
          maximumSelections: maximumPlanningSelections(snapshot),
          requestId: cycle.requestId,
          automatic: true,
          attemptStartedAt: cycle.startedAt,
          progress: () => Effect.void,
        })
        .pipe(Effect.tapError(() => clearRetiredPlanningCycle(cycle, readStatus)));
    type PlanningPreview = Effect.Success<ReturnType<Plan['preview']>>;
    const acceptPlannedActions = (
      snapshot: ScheduleStatus,
      accepted: ExecutionCycle,
      additions: NonNullable<PlanningPreview['additions']>,
      readStatus: ReadScheduleStatus
    ) =>
      Effect.gen(function* () {
        if (
          !(yield* store.save({
            ...snapshot.state,
            revision: snapshot.state.revision + 1,
            controlsRevision: snapshot.state.controlsRevision ?? snapshot.state.revision,
            cycle: accepted,
            actions: [
              ...(snapshot.state.actions ?? []),
              ...additions.map((action) => ({ action, state: 'queued' as const })),
            ],
          }))
        )
          return yield* readStatus();
        if (accepted.modelAttemptId) yield* planningSafety.accepted(accepted.modelAttemptId);
        const acceptedState = yield* store.read();
        if (acceptedState.cycle?.requestId === accepted.requestId)
          yield* store.save({
            ...acceptedState,
            revision: acceptedState.revision + 1,
            cycle: undefined,
          });
        return { kind: 'dispatch-actions' as const, snapshot };
      });
    const acceptPreview = (
      snapshot: ScheduleStatus,
      cycle: ExecutionCycle,
      preview: PlanningPreview,
      readStatus: ReadScheduleStatus
    ) =>
      Effect.gen(function* () {
        // Retain the completed attempt before acceptance bookkeeping. Legacy selections
        // can only be dispatched from an already accepted cycle read above.
        const accepted: ExecutionCycle = {
          ...cycle,
          selected: [],
          scope: requirementsIdentity(preview.input, []),
          modelAttemptId: preview.modelAttemptId,
        };
        if (preview.additions?.length)
          return yield* acceptPlannedActions(snapshot, accepted, preview.additions, readStatus);
        if (!(yield* saveCycle(snapshot.state, accepted, readStatus))) return yield* readStatus();
        if (preview.modelAttemptId) yield* planningSafety.accepted(preview.modelAttemptId);
        lastInput = planningInputIdentity({ ...preview.input, scheduleRevision: undefined });
        yield* saveCycle(yield* store.read(), undefined, readStatus);
        return yield* readStatus();
      });
    const finalizePlanningPreview = (
      cycle: ExecutionCycle,
      preview: PlanningPreview,
      readStatus: ReadScheduleStatus
    ) =>
      Effect.gen(function* () {
        if (preview.kind === 'paused') return yield* readStatus();
        const snapshot = yield* readStatus();
        if (
          preview.kind === 'stale' ||
          preview.input.scheduleRevision !== snapshot.state.revision
        ) {
          yield* Effect.logWarning(
            'Planning inputs changed before batch acceptance; gather and replan',
            {
              requestId: cycle.requestId,
              reason:
                preview.kind === 'stale'
                  ? 'Requirements or planning inputs changed'
                  : 'Schedule changed during planning',
            }
          );
          if (snapshot.state.paused) yield* saveCycle(snapshot.state, undefined, readStatus);
          else yield* replan(snapshot.state, readStatus);
          return yield* readStatus();
        }
        return yield* acceptPreview(snapshot, cycle, preview, readStatus);
      });
    const planCycle = (
      observeAdmission?: ObserveAdmission,
      observeRecoveries?: ObserveRecoveries
    ) =>
      Effect.gen(function* () {
        const readStatus = () => status(observeAdmission, observeRecoveries);
        let snapshot = yield* readStatus();
        if (snapshot.state.paused) return snapshot;
        let cycle = snapshot.state.cycle;
        if (cycle?.selected !== undefined) {
          const recovery = yield* recoverAcceptedCycle(cycle, snapshot, readStatus);
          if (recovery.kind === 'dispatch-legacy') return recovery;
          if (recovery.kind === 'done') return recovery.snapshot;
          snapshot = recovery.snapshot;
          cycle = undefined;
        }
        if (!available(snapshot) && !managedRebase) return snapshot;
        let gathered: PlanningInput | undefined;
        if (!cycle) {
          const reservation = yield* reservePlanningCycle(snapshot, readStatus);
          if (reservation.kind === 'done') return reservation.snapshot;
          cycle = reservation.cycle;
          gathered = reservation.gathered;
        }
        const preview = yield* previewPlanningCycle(snapshot, cycle, gathered, readStatus);
        return yield* finalizePlanningPreview(cycle, preview, readStatus);
      });
    const tick = () =>
      Effect.gen(function* () {
        const state = yield* store.read();
        if (
          state.actions?.some((record) => record.state === 'queued' || record.state === 'running')
        ) {
          // Unobserved admissions still occupy a slot. Git-only rebase phases
          // can advance while recovery capacity remains unknown.
          yield* advanceActions(
            { state, jobs: state.admissions.map(() => ({ kind: 'empty' })) },
            { kind: 'refresh', readRecoveries: issues.recoveries?.() }
          );
        }
        if (runner.repairEnabled)
          yield* reconcileCiRepairs(
            store,
            runner,
            status,
            (snapshot) => continuationCapacity(snapshot, batchSlots(snapshot.state)),
            yield* time.now()
          );
        // Retained branch writers finish before the next receipt-driven pass.
        yield* reconcile();
        const next = yield* withReceiptDispatch(planCycle);
        if (!('kind' in next)) return yield* currentStatus(next);
        if (next.kind === 'dispatch-legacy') yield* dispatch(next.cycle);
        else yield* advanceActions(yield* currentStatus(next.snapshot), { kind: 'ready' });
        return yield* currentStatus(yield* withReceiptDispatch(status));
      });
    const owned = <A>(
      work: Effect.Effect<A, Unavailable>,
      busy: () => Effect.Effect<A, Unavailable>
    ) =>
      store
        .withCycle(work)
        .pipe(Effect.flatMap(Option.match({ onNone: busy, onSome: Effect.succeed })));
    const claimResume = (claim: ResumeClaim, target: Status, snapshot: ScheduleStatus) =>
      Effect.gen(function* () {
        const { state } = snapshot;
        // A prior uncertain send must be reconciled, never retried based on a rejected stale command.
        if (state.resuming?.some((existing) => existing.issue === claim.issue)) return false;
        if (
          !resumeCapacity(target, snapshot) ||
          (snapshot.state.cycle !== undefined && !active(target))
        )
          return false;
        return yield* store.save({
          ...state,
          revision: state.revision + 1,
          resuming: [...(state.resuming ?? []), claim],
        });
      });
    const releaseResume = (claim: ResumeClaim) =>
      Effect.gen(function* () {
        for (;;) {
          const current = yield* store.read();
          const claims = current.resuming ?? [];
          if (
            yield* store.save({
              ...current,
              revision: current.revision + 1,
              resuming: claims.filter((existing) => !sameResume(existing, claim)),
            })
          )
            return;
        }
      });
    return {
      retry: (command, revision) =>
        Effect.gen(function* () {
          if (permissions?.automationBlocked) return { kind: 'rejected' as const };
          const snapshot = yield* status();
          const target = retryTarget(snapshot, command, revision);
          if (target === undefined) return { kind: 'rejected' as const };
          const claim = {
            issue: target.intent.issue,
            index: command.index,
            runId: command.runId,
            retryThreadId: command.threadId,
            run: observedRun(target),
          };
          if (!(yield* claimResume(claim, target, snapshot))) return { kind: 'occupied' as const };
          const result = yield* (yield* pool.job(target.intent.issue)).retry(command).pipe(
            Effect.catch((error) =>
              Effect.gen(function* () {
                if (error.launchNotSent) yield* releaseResume(claim);
                return yield* Effect.fail(error);
              })
            )
          );
          if (result.kind === 'rejected' || resolvedStart(claim, result))
            yield* releaseResume(claim);
          return result;
        }).pipe(
          (work) => owned(work, () => Effect.succeed({ kind: 'occupied' as const })),
          writers.withPermits(1),
          Effect.withSpan('factory.scheduler.retry')
        ),
      authorizeRecovery: (issue, continuation) =>
        permissions?.automationBlocked ? Effect.succeed(false) : admitRecovery(issue, continuation),
      status,
      configure: (command) =>
        Effect.gen(function* () {
          if (!limit(command.concurrency) || !limit(command.allowance)) return 'rejected' as const;
          const state = yield* store.read();
          if (command.revision !== state.revision && command.revision !== state.controlsRevision)
            return 'conflict' as const;
          const ignoredCiChecks = command.ignoredCiChecks
            ? [...new Set(command.ignoredCiChecks)].sort()
            : state.ignoredCiChecks;
          // The configured names are included in Factory agent prompts.
          if (
            ignoredCiChecks &&
            Buffer.byteLength(JSON.stringify(ignoredCiChecks)) > maxIgnoredCiChecksBytes
          )
            return 'invalid-ci-rules' as const;
          if (
            command.execution &&
            (!executionConfiguration ||
              !supportsExecutionSettings(
                yield* executionConfiguration.catalog(command.execution.model),
                command.execution
              ))
          )
            return 'unsupported-execution' as const;
          return yield* planningSafety.configure({
            ...command,
            execution: command.execution ?? state.execution,
            ignoredCiChecks,
            revision: state.revision,
          });
        }).pipe(Effect.withSpan('factory.scheduler.configure')),
      start: (command) =>
        Effect.gen(function* () {
          if (rejectsManualStart(command)) return { kind: 'rejected' as const };
          const issue = yield* issues.inspect(command.issue);
          if (!eligible(issue) || issue.joinRequired) return { kind: 'rejected' as const };
          const snapshot = yield* status();
          if (
            snapshot.state.cycle ||
            !available(snapshot) ||
            snapshot.state.actions?.some(
              (record) =>
                record.state === 'queued' &&
                isImplementation(record.action) &&
                record.action.issue === command.issue
            )
          )
            return { kind: 'occupied' as const };
          if (
            !dispatchable(
              issue,
              prerequisiteJobs(issue, snapshot, issue.blockers),
              command.includeCodeFromIssues
            )
          )
            return { kind: 'rejected' as const };
          const resolved = prerequisiteStart(command, issue.prerequisite);
          if (!(yield* reserve(resolved, snapshot))) return { kind: 'occupied' as const };
          const admission = (yield* store.read()).admissions.find(
            (item) => item.issue === command.issue
          );
          if (!admission) return { kind: 'occupied' as const };
          return yield* startRetained(yield* pool.job(command.issue), admission);
        }).pipe(
          (work) => owned(work, () => Effect.succeed({ kind: 'occupied' as const })),
          writers.withPermits(1),
          Effect.withSpan('factory.scheduler.start')
        ),
      tick: (_base) =>
        owned(permissions?.automationBlocked ? retainedStatus() : tick(), status).pipe(
          writers.withPermits(1),
          Effect.withSpan('factory.scheduler.tick')
        ),
      resume: (command) =>
        Effect.gen(function* () {
          if (permissions?.automationBlocked) return { kind: 'rejected' as const };
          const snapshot = yield* status();
          const target = snapshot.jobs.find(
            (job) => job.kind === 'job' && job.intent.id === command.jobId
          );
          if (target?.kind !== 'job') return { kind: 'rejected' as const };
          const issue = target.intent.issue;
          const claim = {
            issue,
            ...resumeIdentity(command),
            run: observedRun(target),
          };
          if (!(yield* claimResume(claim, target, snapshot))) return { kind: 'occupied' as const };
          const job = yield* pool.job(issue);
          const result = yield* job.resume(command);
          if (result.kind === 'rejected' || resolvedStart(claim, result))
            yield* releaseResume(claim);
          return result;
        }).pipe(
          (work) => owned(work, () => Effect.succeed({ kind: 'occupied' as const })),
          writers.withPermits(1),
          Effect.withSpan('factory.scheduler.resume')
        ),
      cancel: (id) =>
        Effect.gen(function* () {
          const job = yield* commandJob(id);
          return job ? yield* job.cancel(id) : { kind: 'rejected' as const };
        }),
    } satisfies Scheduler;
  })
);

function withAdmission(
  state: ScheduleState,
  command: Start,
  action: ActionRecord | undefined
): ScheduleState {
  const released = (state.released ?? []).filter((item) => item.admission.issue === command.issue);
  const lastRelease = released.at(-1);
  const admission = {
    ...command,
    execution: state.execution,
    ...(lastRelease
      ? {
          generation: released.length,
          context: lastRelease.admission.context ?? command.context,
        }
      : {}),
  };
  return {
    ...state,
    revision: state.revision + 1,
    actions: action
      ? state.actions?.map((record) =>
          record === action ? { ...record, state: 'running' as const } : record
        )
      : state.actions,
    admissions: [...state.admissions, admission],
  };
}

function validStart(command: Start) {
  return (
    Number.isSafeInteger(command.issue) &&
    command.issue > 0 &&
    command.context.length <= 16000 &&
    /^[a-f0-9]{40}$/.test(command.base)
  );
}
function hasFrontier(input: PlanningInput, state: ScheduleState) {
  return input.issues.some(
    (issue) =>
      issue.open &&
      issue.labels.includes('ready-for-agent') &&
      !state.admissions.some((a) => a.issue === issue.number) &&
      !state.actions?.some(
        (record) =>
          record.state !== 'failed' &&
          isImplementation(record.action) &&
          record.action.issue === issue.number
      )
  );
}

function finished(job: Extract<Status, { kind: 'job' }>) {
  return (
    job.launchRejected ||
    job.cancelled ||
    job.delivery?.ready ||
    job.delivery?.landed ||
    job.delivery?.activity === 'cancelled'
  );
}
function retryTarget(snapshot: ScheduleStatus, command: Retry, revision: number) {
  const target = snapshot.jobs.find((job) => job.kind === 'job' && job.intent.id === command.jobId);
  if (
    snapshot.state.revision !== revision ||
    snapshot.state.paused ||
    target?.kind !== 'job' ||
    !target.retry ||
    target.retry.runId !== command.runId ||
    target.retry.threadId !== command.threadId
  )
    return undefined;
  return target;
}
function resumeCapacity(target: Status, snapshot: ScheduleStatus) {
  return (
    active(target) ||
    snapshot.state.concurrency === -1 ||
    slots(snapshot.state, snapshot.jobs) + recoverySlots(snapshot) < snapshot.state.concurrency
  );
}
function observedRun(job: Status) {
  return job.kind === 'job' && job.execution.kind === 'found' ? job.execution.run : undefined;
}
function sameResume(first: ResumeClaim, second: ResumeClaim) {
  return (
    first.issue === second.issue &&
    first.index === second.index &&
    first.questionId === second.questionId &&
    first.runId === second.runId
  );
}
function recoveredResume(claim: ResumeClaim, jobs: readonly Status[]) {
  const job = jobs.find((job) => job.kind === 'job' && job.intent.issue === claim.issue);
  if (job?.kind !== 'job') return false;
  if (finished(job)) return true;
  if (claim.retryThreadId && job.execution.kind === 'found')
    return job.execution.threadId !== claim.retryThreadId && job.execution.run !== undefined;
  const run = observedRun(job);
  return successorRun(claim.run, run);
}
function successorRun(previous: ResumeClaim['run'], current: ResumeClaim['run']) {
  if (!previous || !current) return false;
  return current.id !== previous.id && current.ordinal > previous.ordinal;
}

function resolvedStart(claim: ResumeClaim, result: import('../job/index.js').StartResult) {
  return result.kind === 'job' && recoveredResume(claim, [result]);
}

function prerequisiteStart(
  command: Start,
  prerequisite?: { base: string; prBase: string; evidence: string }
): Start {
  return prerequisite
    ? {
        ...command,
        base: prerequisite.base,
        prBase: prerequisite.prBase,
        prerequisiteEvidence: prerequisite.evidence,
      }
    : command;
}

function dispatchable(
  issue: Parameters<typeof eligible>[0] & { blockers: readonly number[] },
  jobs: readonly Status[],
  included: readonly number[] = []
) {
  return eligible(issue) && !locallyBlocked([...issue.blockers, ...included], jobs);
}

function prerequisiteJobs(
  issue: Pick<PlanningIssue, 'blockersReady' | 'joinRequired'>,
  snapshot: ScheduleStatus,
  included: readonly number[]
) {
  return issue.blockersReady && !issue.joinRequired
    ? filterRebasedCiWait(snapshot.jobs, included, snapshot.state.actions ?? [])
    : snapshot.jobs;
}

function continuationMatches(
  target: Status | undefined,
  receipt: import('../job/index.js').ContinuationReceipt
) {
  if (target?.kind !== 'job' || target.execution.kind !== 'found') return false;
  return (
    target.execution.threadId === receipt.threadId && target.execution.run?.id === receipt.run.id
  );
}
function continuationCapacity(snapshot: ScheduleStatus, reserved = 0) {
  return (
    snapshot.state.concurrency === -1 ||
    slots(snapshot.state, snapshot.jobs) + recoverySlots(snapshot) + reserved <
      snapshot.state.concurrency
  );
}

function resumeIdentity(command: import('../job/index.js').Resume) {
  return 'questionId' in command
    ? { index: command.index, questionId: command.questionId }
    : { index: command.index, runId: command.runId };
}

export function capacityOccupied(snapshot: ScheduleStatus) {
  return slots(snapshot.state, snapshot.jobs) + recoverySlots(snapshot);
}
