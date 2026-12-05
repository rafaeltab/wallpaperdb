import { Deferred, Effect, Fiber, Queue, Schedule, Semaphore } from 'effect';
import type { ObserveAdmission, Start, Status, Unavailable } from '../job/index.js';
import type { PublishedRebase, RebaseProgress } from '../rebase/index.js';
import type {
  ActionRecord,
  ImplementationAction,
  PublishedActionResult,
  RebaseAction,
} from './action-contract.js';
import {
  changedRebase,
  conflictActionId,
  dependenciesPublished,
  failAction,
  filterRebasedCiWait,
  includedIssues,
  isImplementation,
  unchangedRebaseBaseReason,
} from './action-plan.js';
import type { ActionRunner } from './action-runner.js';
import type { ScheduleState, ScheduleStatus, ScheduleStore } from './contract.js';
import { locallyBlocked } from './implementation.js';

type PendingAction = Extract<ActionRecord, { state: 'queued' | 'running' }>;
type PendingRebase = PendingAction & { readonly action: RebaseAction };
type ActionResult =
  | PublishedActionResult
  | {
      reason: string;
      release?: boolean;
      abandonedJobId?: string;
      abandonedJob?: { admission: Start; jobId: string };
    };
type DispatchEvent =
  | { readonly kind: 'changed' | 'observations-settled' }
  | { readonly kind: 'finished'; readonly id: string };
type ImplementationPreparation = Start | 'waiting-for-admission' | undefined;
type RecoveryObservation = Effect.Effect<NonNullable<ScheduleStatus['recoveries']>, Unavailable>;
export type ObserveRecoveries = (read: RecoveryObservation) => RecoveryObservation;
type DispatchMode =
  | {
      readonly kind: 'refresh';
      readonly readRecoveries?: RecoveryObservation;
    }
  | { readonly kind: 'ready' }
  | {
      readonly kind: 'receipts';
      readonly observe: (
        observeAdmission: ObserveAdmission,
        observeRecoveries: ObserveRecoveries
      ) => Effect.Effect<void>;
      readonly readRecoveries: RecoveryObservation;
    };
type InFlight =
  | {
      readonly kind: 'preparing';
      readonly action: ImplementationAction;
      readonly fiber: Fiber.Fiber<ImplementationPreparation, Unavailable>;
    }
  | {
      readonly kind: 'rebasing';
      readonly fiber: Fiber.Fiber<PublishedRebase | undefined, Unavailable>;
    }
  | { readonly kind: 'launching' | 'observing'; readonly fiber: Fiber.Fiber<void, Unavailable> };

function countActiveWork(active: ReadonlyMap<string, InFlight>) {
  let rebasing = 0;
  let preparing = 0;
  for (const work of active.values()) {
    if (work.kind === 'rebasing') rebasing++;
    if (work.kind === 'preparing') preparing++;
  }
  return { rebasing, preparing };
}

function failUnchangedRebaseConsumers(actions: readonly ActionRecord[], id: string) {
  const conflictId = conflictActionId(id);
  let next = actions;
  for (const { action } of actions) {
    if (
      isImplementation(action) &&
      action.base.kind === 'action' &&
      (action.base.id === id || action.base.id === conflictId)
    )
      next = failAction(next, action.id, unchangedRebaseBaseReason);
  }
  return next;
}

function publishActionResult(
  actions: readonly ActionRecord[],
  { action }: PendingAction,
  result: PublishedActionResult,
  revision: number
): readonly ActionRecord[] {
  const next = actions.map((record) =>
    record.action.id === action.id ||
    (record.state === 'running' &&
      record.action.kind === 'conflict-resolution' &&
      record.action.rebase === action.id)
      ? {
          action: record.action,
          state: 'published' as const,
          result,
          ...(record.action.kind === 'rebase' ? { publishedRevision: revision } : {}),
        }
      : record
  );
  return action.kind === 'rebase' && !changedRebase(result)
    ? failUnchangedRebaseConsumers(next, action.id)
    : next;
}

function abandonedAttempt(state: ScheduleState, id: string, result: ActionResult) {
  const admission = state.admissions.find((candidate) => candidate.actionId === id);
  return (
    ('abandonedJob' in result ? result.abandonedJob : undefined) ??
    ('abandonedJobId' in result && result.abandonedJobId && admission
      ? { admission, jobId: result.abandonedJobId }
      : undefined)
  );
}

function stateWithActionResult(
  state: ScheduleState,
  action: PendingAction,
  result: ActionResult
): ScheduleState {
  const id = action.action.id;
  const actions = state.actions ?? [];
  const revision = state.revision + 1;
  const next =
    'reason' in result
      ? failAction(actions, id, result.reason)
      : publishActionResult(actions, action, result, revision);
  const abandoned = abandonedAttempt(state, id, result);
  return {
    ...state,
    revision,
    actions: next,
    released: abandoned ? [...(state.released ?? []), abandoned] : state.released,
    admissions:
      'release' in result && result.release
        ? state.admissions.filter((admission) => admission.actionId !== id)
        : state.admissions,
  };
}

function actionsWithRebaseCheckpoint(
  actions: readonly ActionRecord[],
  action: RebaseAction,
  progress: RebaseProgress
): readonly ActionRecord[] {
  const next: ActionRecord[] = actions.map((record) =>
    record.action.id === action.id
      ? {
          action,
          state: 'running',
          progress,
          ...(record.state === 'running' &&
            record.conflictSlot &&
            progress.phase !== 'replayed' && { conflictSlot: true }),
        }
      : record
  );
  if (
    progress.phase === 'conflicted' &&
    !actions.some(({ action: entry }) => entry.id === conflictActionId(action.id))
  )
    next.push({
      state: 'running',
      action: {
        id: conflictActionId(action.id),
        kind: 'conflict-resolution',
        reason: 'Git reported a conflict replaying the pinned topic',
        dependsOn: [],
        rebase: action.id,
      },
    });
  return next;
}

function needsConflictSlot(record: PendingRebase) {
  return (
    record.state === 'running' &&
    !record.conflictSlot &&
    (record.progress?.phase === 'conflicted' || record.progress?.phase === 'reviewing')
  );
}

function rebaseOverlaps(
  plan: readonly ActionRecord[],
  id: string,
  { branch, target }: { readonly branch: string; readonly target: string }
) {
  return plan.some(
    (record) =>
      record.state === 'running' &&
      record.action.kind === 'rebase' &&
      record.action.id !== id &&
      record.progress !== undefined &&
      (record.progress.comparison.branch === branch ||
        record.progress.comparison.branch === target ||
        record.progress.comparison.target === branch)
  );
}

export function actionScheduler({
  store,
  runner,
  observeJob,
  reserve,
  hasCapacity,
  hasRecoveryCapacity,
  readActiveRecoveries,
}: {
  store: ScheduleStore;
  runner: ActionRunner;
  observeJob: (admission: Start) => Effect.Effect<Status, Unavailable>;
  reserve: (command: Start, snapshot: ScheduleStatus) => Effect.Effect<boolean, Unavailable>;
  hasCapacity: (snapshot: ScheduleStatus) => boolean;
  hasRecoveryCapacity: (snapshot: ScheduleStatus) => boolean;
  readActiveRecoveries: () => RecoveryObservation;
}) {
  const updateAction = (id: string, result: ActionResult) =>
    Effect.gen(function* () {
      for (;;) {
        const state = yield* store.read();
        const action = state.actions?.find((record) => record.action.id === id);
        if (!action || action.state === 'failed' || action.state === 'published') return false;
        if (yield* store.save(stateWithActionResult(state, action, result))) return true;
      }
    });
  const deferAdmission = (admission: Start) =>
    Effect.gen(function* () {
      for (;;) {
        const state = yield* store.read();
        const reserved = state.admissions.find(
          (entry) =>
            entry.actionId === admission.actionId &&
            entry.issue === admission.issue &&
            entry.generation === admission.generation &&
            entry.base === admission.base &&
            entry.basePullRequest === admission.basePullRequest &&
            entry.prBase === admission.prBase &&
            entry.selectionBase === admission.selectionBase
        );
        const record = state.actions?.find(({ action }) => action.id === admission.actionId);
        if (!reserved || record?.state !== 'running') return;
        if (
          yield* store.save({
            ...state,
            revision: state.revision + 1,
            actions: state.actions?.map((entry) =>
              entry === record ? { ...entry, state: 'queued' as const } : entry
            ),
            admissions: state.admissions.filter((entry) => entry !== reserved),
          })
        )
          return;
      }
    });
  return (observed: ScheduleStatus, mode: DispatchMode) =>
    Effect.gen(function* () {
      const reservations = yield* Semaphore.make(1);
      const continuations = yield* Semaphore.make(4);
      const rebaseObservations = yield* Semaphore.make(4);
      const events = yield* Queue.unbounded<DispatchEvent>();
      const admissions = observed.state.admissions;
      const records = observed.state.actions ?? [];
      const refreshJobs = mode.kind === 'refresh';
      const readRecoveries = mode.kind === 'ready' ? undefined : mode.readRecoveries;
      const observedPublications = new Set<string>();
      const actionsAtStart =
        mode.kind === 'receipts' ? new Set(records.map(({ action }) => action.id)) : undefined;
      let recoveries = readRecoveries ? undefined : (observed.recoveries ?? []);
      const jobsByIssue = new Map<number, { admission: Start; job?: Status; sequence: number }>(
        admissions.map((admission, index) => [
          admission.issue,
          { admission, job: observed.jobs[index], sequence: 0 },
        ])
      );
      const snapshot = () =>
        Effect.map(
          store.read(),
          (state): ScheduleStatus => ({
            ...observed,
            state,
            recoveries,
            jobs: state.admissions.map((admission): Status => {
              const previous = jobsByIssue.get(admission.issue);
              return previous?.admission.actionId === admission.actionId &&
                previous?.admission.generation === admission.generation &&
                previous?.job
                ? previous.job
                : { kind: 'empty' };
            }),
          })
        );
      const hasKnownCapacity = (status: ScheduleStatus) =>
        status.recoveries !== undefined && hasCapacity(status);
      const unobservedIssues = (status: ScheduleStatus) =>
        new Set(
          status.state.admissions.flatMap((admission, index) =>
            status.jobs[index]?.kind === 'job' ? [] : [admission.issue]
          )
        );
      const localPrerequisitesReady = (
        status: ScheduleStatus,
        included: readonly number[],
        unobserved: ReadonlySet<number>
      ) =>
        included.every((issue) => !unobserved.has(issue)) &&
        !locallyBlocked(
          included,
          filterRebasedCiWait(status.jobs, included, status.state.actions ?? [])
        );
      const changed = Queue.offer(events, { kind: 'changed' }).pipe(Effect.asVoid);
      let observationSequence = 0;
      const observeAdmission: ObserveAdmission = (admission, read) =>
        Effect.gen(function* () {
          const sequence = ++observationSequence;
          const job = yield* read;
          const previous = jobsByIssue.get(admission.issue);
          if (!previous || previous.sequence < sequence) {
            jobsByIssue.set(admission.issue, { admission, job, sequence });
            yield* changed;
          }
          return job;
        });
      const finished = (id: string) =>
        Queue.offer(events, { kind: 'finished', id }).pipe(Effect.asVoid);
      let recoveryRead = 0;
      let appliedRecoveryRead = 0;
      const observeRecoveries: ObserveRecoveries = (read) =>
        Effect.gen(function* () {
          const sequence = ++recoveryRead;
          const result = yield* read;
          if (sequence > appliedRecoveryRead) {
            appliedRecoveryRead = sequence;
            recoveries = result;
            yield* changed;
          }
          return result;
        });
      const refreshActiveRecoveries = () =>
        observeRecoveries(readActiveRecoveries()).pipe(
          Effect.catch((error) =>
            Effect.logWarning('Recovery capacity remains unavailable', {
              operation: error.operation,
            }).pipe(Effect.as(undefined))
          )
        );
      const observeRecoveryCapacity = readRecoveries
        ? observeRecoveries(readRecoveries).pipe(
            Effect.asVoid,
            Effect.catch((error) =>
              Effect.logWarning('Recovery capacity remains unavailable', {
                operation: error.operation,
              })
            )
          )
        : Effect.void;
      const run = (action: ImplementationAction, admission: Start, observedJob?: Status) =>
        Effect.gen(function* () {
          const current = yield* store.read();
          if (
            !current.actions?.some(
              ({ action: entry, state }) => entry.id === action.id && state === 'running'
            )
          )
            return;
          const result = yield* runner.run(action, admission, !current.paused, observedJob).pipe(
            Effect.catch((error) =>
              Effect.logWarning('Implementation outcome remains uncertain', {
                id: action.id,
                operation: error.operation,
              }).pipe(Effect.as({ kind: 'pending' as const }))
            )
          );
          if (result.kind === 'admission-deferred') {
            yield* deferAdmission(admission);
          } else if (result.kind !== 'pending') {
            yield* updateAction(action.id, result);
            if (result.kind === 'published-pr') observedPublications.add(action.id);
          }
        });
      const runningById = new Map(
        records.flatMap(({ state, action }) =>
          state === 'running' && isImplementation(action) ? [[action.id, action] as const] : []
        )
      );
      const observedAdmissions = yield* Effect.forEach(refreshJobs ? admissions : [], (admission) =>
        Effect.gen(function* () {
          const action = admission.actionId ? runningById.get(admission.actionId) : undefined;
          const implementation = action
            ? {
                action,
                receipt: yield* Deferred.make<boolean>(),
                status: yield* Deferred.make<Status | undefined>(),
              }
            : undefined;
          return { admission, implementation };
        })
      );
      const readReceipt = (action: ImplementationAction) =>
        Effect.gen(function* () {
          const publication = yield* runner.readPublication(action).pipe(
            Effect.catch((error) =>
              Effect.logWarning('Accepted publication is unavailable', {
                id: action.id,
                operation: error.operation,
              }).pipe(Effect.as(undefined))
            )
          );
          if (!publication) return false;
          yield* updateAction(action.id, publication);
          observedPublications.add(action.id);
          yield* changed;
          return true;
        });
      const readReceipts = Effect.forEach(
        observedAdmissions,
        ({ implementation }) =>
          Effect.gen(function* () {
            if (!implementation) return;
            const { action, receipt } = implementation;
            yield* Deferred.succeed(receipt, yield* readReceipt(action));
          }),
        { concurrency: 4, discard: true }
      );
      const queuedRebaseDependencies = (plan: readonly ActionRecord[]) =>
        new Set(
          plan.flatMap(({ action, state }) =>
            state === 'queued' && action.kind === 'rebase' ? action.dependsOn : []
          )
        );
      const scanWaitingReceipts = Effect.gen(function* () {
        const { actions = [], admissions } = yield* store.read();
        const waiting = queuedRebaseDependencies(actions);
        const admitted = new Set(admissions.map(({ actionId }) => actionId));
        const pending = actions.flatMap(({ action, state }) =>
          (state === 'queued' || state === 'running') &&
          isImplementation(action) &&
          waiting.has(action.id)
            ? [action]
            : []
        );
        yield* Effect.forEach(
          pending.filter((action) => admitted.has(action.id)),
          readReceipt,
          { concurrency: 4, discard: true }
        );
        return pending.length > 0;
      }).pipe(
        Effect.catch((error) =>
          Effect.logWarning('Waiting publication receipts remain unavailable', {
            operation: error.operation,
          }).pipe(Effect.as(true))
        )
      );
      const observeLateReceipts =
        mode.kind === 'receipts'
          ? mode
              .observe(observeAdmission, observeRecoveries)
              .pipe(Effect.andThen(scanWaitingReceipts), Effect.asVoid)
          : Effect.void;
      const readJob = (admission: Start) =>
        observeAdmission(admission, observeJob(admission)).pipe(
          Effect.catch((error) =>
            Effect.logWarning('Admission observation remains unavailable', {
              issue: admission.issue,
              operation: error.operation,
            }).pipe(Effect.as(undefined))
          )
        );
      const refresh = Effect.forEach(
        observedAdmissions,
        ({ admission, implementation }) =>
          Effect.gen(function* () {
            const job = yield* readJob(admission);
            if (implementation) yield* Deferred.succeed(implementation.status, job);
          }),
        { concurrency: 4, discard: true }
      );
      const resumeAdmissions = Effect.forEach(
        observedAdmissions,
        ({ admission, implementation }) =>
          Effect.gen(function* () {
            if (!implementation || (yield* Deferred.await(implementation.receipt))) return;
            const job = yield* Deferred.await(implementation.status);
            if (job)
              yield* run(implementation.action, admission, job).pipe(
                continuations.withPermits(1),
                Effect.andThen(changed)
              );
          }),
        { concurrency: 'unbounded', discard: true }
      );
      const released = Effect.forEach(
        refreshJobs
          ? [...runningById.keys()].filter(
              (id) => !admissions.some((admission) => admission.actionId === id)
            )
          : [],
        (id) => updateAction(id, { reason: 'Implementation admission was released' }),
        { discard: true }
      );
      const refreshRebasedOwners = (rebase: PublishedRebase) =>
        Effect.gen(function* () {
          const current = yield* snapshot();
          const plan = current.state.actions ?? [];
          const consumers = plan.flatMap(({ action, state }) =>
            state === 'queued' && isImplementation(action) ? [action] : []
          );
          const needed = new Set(consumers.flatMap(includedIssues));
          const baseOwners = new Set(
            consumers.flatMap(({ base }) =>
              base.kind === 'pr' && base.pr === rebase.pr && base.head === rebase.head
                ? [base.issue]
                : []
            )
          );
          const owners = new Set(
            plan.flatMap((record) =>
              record.state === 'published' &&
              isImplementation(record.action) &&
              record.result.pr === rebase.pr &&
              record.result.url === rebase.url
                ? [record.action.id]
                : []
            )
          );
          const affected = current.state.admissions.filter((admission, index) => {
            if (!needed.has(admission.issue)) return false;
            const job = current.jobs[index];
            return (
              baseOwners.has(admission.issue) ||
              (admission.actionId && owners.has(admission.actionId)) ||
              (job?.kind === 'job' && job.intent.branch === rebase.branch)
            );
          });
          yield* Effect.forEach(
            affected,
            (admission) => readJob(admission).pipe(rebaseObservations.withPermits(1)),
            { concurrency: 4, discard: true }
          );
        });
      const prepareImplementation = (
        action: ImplementationAction,
        included: readonly number[],
        plan: readonly ActionRecord[]
      ): Effect.Effect<ImplementationPreparation, Unavailable> =>
        Effect.gen(function* () {
          const resolved = yield* runner.resolve(action, plan).pipe(
            Effect.catch((error) =>
              Effect.logWarning('Action base observation failed', {
                id: action.id,
                operation: error.operation,
              }).pipe(Effect.as({ kind: 'blocked' as const }))
            )
          );
          if (resolved.kind === 'failed') {
            yield* Effect.gen(function* () {
              const abandonedJob =
                action.base.kind !== 'main'
                  ? yield* runner.rejectUnclaimedLaunch(action)
                  : undefined;
              yield* updateAction(action.id, { ...resolved, abandonedJob });
            }).pipe(
              Effect.catch((error) =>
                Effect.logWarning('Unclaimed implementation retirement remains unavailable', {
                  id: action.id,
                  operation: error.operation,
                })
              )
            );
          }
          if (resolved.kind !== 'resolved') return undefined;
          return yield* reservations.withPermits(1)(
            Effect.gen(function* () {
              let current = yield* snapshot();
              for (;;) {
                if (
                  !hasKnownCapacity(current) ||
                  !localPrerequisitesReady(current, included, unobservedIssues(current))
                )
                  return 'waiting-for-admission' as const;
                // A live recovery can replace its durable claim between dispatch and admission.
                const activeRecoveries = yield* refreshActiveRecoveries();
                if (!activeRecoveries) return undefined;
                const latest = yield* snapshot();
                if (latest.state.revision !== current.state.revision) {
                  current = latest;
                  continue;
                }
                current = latest;
                if (
                  !hasKnownCapacity(current) ||
                  !localPrerequisitesReady(current, included, unobservedIssues(current))
                )
                  return 'waiting-for-admission' as const;
                if (yield* reserve(resolved.command, current))
                  return (yield* store.read()).admissions.find(
                    (candidate) => candidate.actionId === action.id
                  );
                const next = yield* snapshot();
                if (next.state.revision === current.state.revision) return undefined;
                current = next;
              }
            })
          );
        });
      const dispatch = Effect.scoped(
        Effect.gen(function* () {
          if (queuedRebaseDependencies(records).size > 0) {
            // Read only local receipts while a queued rebase needs them. The dispatch
            // scope stops the scan when this pass finishes.
            const interval = '250 millis';
            yield* Effect.sleep(interval).pipe(
              Effect.andThen(
                scanWaitingReceipts.pipe(
                  Effect.repeat({
                    schedule: Schedule.spaced(interval),
                    while: (waiting) => waiting,
                  })
                )
              ),
              Effect.forkScoped
            );
          }
          const deferred = new Set<string>();
          const blocked = new Map<string, { readonly branch: string; readonly target: string }>();
          const attempted = new Set<string>();
          const active = new Map<string, InFlight>();
          let observing = true;

          const canReserveConflict = (current: ScheduleStatus) =>
            !current.state.paused &&
            current.recoveries !== undefined &&
            hasRecoveryCapacity(current);
          const inspectConflictReservation = (current: ScheduleStatus, id: string) => {
            const actions = current.state.actions ?? [];
            const record = actions.find(({ action }) => action.id === id);
            if (record?.state !== 'running' || current.state.paused)
              return { kind: 'ineligible' } as const;
            if (record.conflictSlot) return { kind: 'held' } as const;
            if (!canReserveConflict(current)) return { kind: 'ineligible' } as const;
            return { kind: 'needs-refresh', actions, record } as const;
          };

          const reserveConflict = (id: string) =>
            Effect.gen(function* () {
              for (;;) {
                const current = yield* snapshot();
                const reservation = inspectConflictReservation(current, id);
                if (reservation.kind === 'ineligible') return false;
                if (reservation.kind === 'held') return true;
                const { actions, record } = reservation;
                // Status can replace a durable legacy claim with a live worker.
                // Observe both capacity representations against the same revision.
                if (!(yield* refreshActiveRecoveries())) {
                  deferred.add(id);
                  return false;
                }
                const latest = yield* snapshot();
                if (latest.state.revision !== current.state.revision) continue;
                if (!canReserveConflict(latest)) return false;
                if (
                  yield* store.save({
                    ...current.state,
                    revision: current.state.revision + 1,
                    actions: actions.map((entry) =>
                      entry === record ? { ...record, conflictSlot: true } : entry
                    ),
                  })
                )
                  return true;
              }
            });

          function* saveRebaseCheckpoint(candidate: PendingRebase, progress: RebaseProgress) {
            const { action } = candidate;
            for (;;) {
              const current = yield* store.read();
              const actions = current.actions ?? [];
              if (
                !actions.some(
                  (record) => record.action.id === action.id && record.state === candidate.state
                )
              )
                return;
              // Pinning only observes refs. Check the current owners in the same
              // revision that saves the reservation, before replay can publish.
              if (
                progress.phase === 'pinned' &&
                rebaseOverlaps(actions, action.id, progress.comparison)
              ) {
                blocked.set(action.id, progress.comparison);
                return;
              }
              if (
                yield* store.save({
                  ...current,
                  revision: current.revision + 1,
                  actions: actionsWithRebaseCheckpoint(actions, action, progress),
                })
              )
                return;
            }
          }

          const advance = (candidate: PendingRebase, plan: readonly ActionRecord[]) =>
            Effect.gen(function* () {
              const { action } = candidate;
              if (needsConflictSlot(candidate) && !(yield* reserveConflict(action.id))) return;
              const outcome = yield* runner
                .rebase(
                  action,
                  plan,
                  candidate.state === 'running' ? candidate.progress : undefined
                )
                .pipe(
                  Effect.catch((error) =>
                    Effect.logWarning('Rebase outcome remains uncertain', {
                      id: action.id,
                      operation: error.operation,
                    }).pipe(Effect.as({ kind: 'pending' as const }))
                  )
                );
              if (outcome.kind === 'pending') {
                deferred.add(action.id);
                return;
              }
              if (outcome.kind !== 'checkpoint') {
                const recorded = yield* updateAction(action.id, outcome);
                if (outcome.kind !== 'published-pr') return;
                observedPublications.add(action.id);
                observedPublications.add(conflictActionId(action.id));
                if (recorded) yield* runner.registerRebaseStack(action, plan, outcome);
                return changedRebase(outcome);
              }
              yield* saveRebaseCheckpoint(candidate, outcome.progress);
              return undefined;
            });

          const dispatchCandidate = (
            record: ActionRecord,
            published: ReadonlySet<string>
          ): PendingAction | undefined => {
            const { action, state } = record;
            if (
              (state !== 'queued' && state !== 'running') ||
              active.has(action.id) ||
              !dependenciesPublished(action, published) ||
              (actionsAtStart &&
                (!actionsAtStart.has(action.id) ||
                  !action.dependsOn.some((id) => observedPublications.has(id))))
            )
              return;
            return record;
          };

          // Delegating these generators keeps skipped work from adding Effect scheduling points.
          function* startRebase(
            candidate: PendingRebase,
            current: ScheduleStatus,
            plan: readonly ActionRecord[]
          ) {
            const { action } = candidate;
            if (deferred.has(action.id)) return false;
            const comparison = blocked.get(action.id);
            if (comparison && rebaseOverlaps(plan, action.id, comparison)) return false;
            if (needsConflictSlot(candidate) && !canReserveConflict(current)) return false;
            blocked.delete(action.id);
            const fiber = yield* advance(candidate, plan).pipe(
              Effect.ensuring(finished(action.id)),
              Effect.forkScoped
            );
            active.set(action.id, { kind: 'rebasing', fiber });
            return true;
          }

          function* startPreparation(
            action: ImplementationAction,
            current: ScheduleStatus,
            unknown: ReadonlySet<number>,
            plan: readonly ActionRecord[]
          ) {
            if (attempted.has(action.id)) return false;
            const included = includedIssues(action);
            if (!localPrerequisitesReady(current, included, unknown)) return false;
            attempted.add(action.id);
            const fiber = yield* prepareImplementation(action, included, plan).pipe(
              Effect.ensuring(finished(action.id)),
              Effect.forkScoped
            );
            active.set(action.id, { kind: 'preparing', action, fiber });
            return true;
          }

          function* dispatchReadyActions(current: ScheduleStatus, plan: readonly ActionRecord[]) {
            const published = new Set(
              plan.filter((record) => record.state === 'published').map(({ action }) => action.id)
            );
            const capacity = hasKnownCapacity(current);
            const unknown = unobservedIssues(current);
            let { rebasing, preparing } = countActiveWork(active);
            for (const entry of plan) {
              const record = dispatchCandidate(entry, published);
              if (!record) continue;
              const { action, state } = record;
              if (action.kind === 'rebase') {
                if (rebasing >= 4) continue;
                if (yield* startRebase({ ...record, action }, current, plan)) rebasing++;
              } else if (
                action.kind === 'implement' &&
                state === 'queued' &&
                capacity &&
                preparing < 4
              ) {
                if (yield* startPreparation(action, current, unknown, plan)) preparing++;
              }
            }
          }

          function* finishWork(id: string) {
            const work = active.get(id);
            if (!work) return;
            active.delete(id);
            if (work.kind === 'preparing') {
              const admission = yield* Fiber.join(work.fiber);
              if (admission === 'waiting-for-admission') {
                // Capacity and prerequisite observations can change during this pass.
                attempted.delete(id);
                return;
              }
              if (!admission) return;
              const fiber = yield* run(work.action, admission).pipe(
                Effect.ensuring(finished(id)),
                Effect.forkScoped
              );
              active.set(id, { kind: 'launching', fiber });
            } else if (work.kind === 'rebasing') {
              const rebase = yield* Fiber.join(work.fiber);
              if (!rebase) return;
              const fiber = yield* refreshRebasedOwners(rebase).pipe(
                Effect.ensuring(finished(id)),
                Effect.forkScoped
              );
              active.set(id, { kind: 'observing', fiber });
            } else {
              yield* Fiber.join(work.fiber);
            }
          }

          for (;;) {
            const current = yield* snapshot();
            const plan = current.state.actions ?? [];
            if (!current.state.paused) yield* dispatchReadyActions(current, plan);
            if (!active.size && !observing) return;
            const event = yield* Queue.take(events);
            if (event.kind === 'observations-settled') observing = false;
            if (event.kind === 'finished') yield* finishWork(event.id);
          }
        })
      );
      const observeDispatchInputs = Effect.all(
        [
          observeRecoveryCapacity,
          readReceipts,
          refresh,
          resumeAdmissions,
          released,
          observeLateReceipts,
        ],
        { concurrency: 'unbounded', discard: true }
      ).pipe(
        Effect.ensuring(Queue.offer(events, { kind: 'observations-settled' }).pipe(Effect.asVoid))
      );
      yield* Effect.all([observeDispatchInputs, dispatch], {
        concurrency: 'unbounded',
        discard: true,
      });
    });
}
