import { Deferred, Effect, Fiber, Queue, Semaphore } from 'effect';
import type { Start, Status, Unavailable } from '../job/index.js';
import type { ActionRecord, ImplementationAction, RebaseAction } from './action-contract.js';
import {
  failAction,
  filterRebasedCiWait,
  includedIssues,
  isImplementation,
} from './action-plan.js';
import type { ActionRunner } from './action-runner.js';
import type { ScheduleStatus, ScheduleStore } from './contract.js';
import { locallyBlocked } from './implementation.js';

type PendingRebase = Extract<ActionRecord, { state: 'queued' | 'running' }> & {
  readonly action: RebaseAction;
};

export function actionScheduler({
  store,
  runner,
  observeJob,
  reserve,
  hasCapacity,
}: {
  store: ScheduleStore;
  runner: ActionRunner;
  observeJob: (admission: Start) => Effect.Effect<Status, Unavailable>;
  reserve: (command: Start, snapshot: ScheduleStatus) => Effect.Effect<boolean, Unavailable>;
  hasCapacity: (snapshot: ScheduleStatus) => boolean;
}) {
  const updateAction = (
    id: string,
    result:
      | Extract<ActionRecord, { state: 'published' }>['result']
      | { reason: string; release?: boolean; abandonedJobId?: string }
  ) =>
    Effect.gen(function* () {
      for (;;) {
        const state = yield* store.read();
        const action = state.actions?.find((record) => record.action.id === id);
        if (!action || action.state === 'failed' || action.state === 'published') return;
        const actions = state.actions ?? [];
        const next =
          'reason' in result
            ? failAction(actions, id, result.reason)
            : actions.map((record) =>
                record.action.id === id
                  ? { action: record.action, state: 'published' as const, result }
                  : record
              );
        const admission = state.admissions.find((candidate) => candidate.actionId === id);
        const abandoned =
          'abandonedJobId' in result && result.abandonedJobId && admission
            ? { admission, jobId: result.abandonedJobId }
            : undefined;
        if (
          yield* store.save({
            ...state,
            revision: state.revision + 1,
            actions: next,
            released: abandoned ? [...(state.released ?? []), abandoned] : state.released,
            admissions:
              'release' in result && result.release
                ? state.admissions.filter((admission) => admission.actionId !== id)
                : state.admissions,
          })
        )
          return;
      }
    });
  return (observed: ScheduleStatus, refreshJobs: boolean) =>
    Effect.gen(function* () {
      const reservations = yield* Semaphore.make(1);
      const queueAccess = yield* Semaphore.make(1);
      const admissions = observed.state.admissions;
      const records = observed.state.actions ?? [];
      const jobsByIssue = new Map<number, { admission: Start; job?: Status }>(
        admissions.map((admission, index) => [
          admission.issue,
          { admission, job: observed.jobs[index] },
        ])
      );
      let outstanding = refreshJobs ? admissions.length : 0;
      let observationChanged = yield* Deferred.make<void>();
      const snapshot = () =>
        Effect.map(
          store.read(),
          (state): ScheduleStatus => ({
            ...observed,
            state,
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
      const unobservedIssues = (status: ScheduleStatus) =>
        new Set(
          status.state.admissions.flatMap((admission, index) =>
            status.jobs[index]?.kind === 'job' ? [] : [admission.issue]
          )
        );
      const notifyObservation = (update?: () => void) =>
        Effect.gen(function* () {
          const next = yield* Deferred.make<void>();
          update?.();
          const previous = observationChanged;
          observationChanged = next;
          yield* Deferred.succeed(previous, undefined);
        });
      const recordObservation = (admission: Start, job: Status | undefined) =>
        notifyObservation(() => {
          jobsByIssue.set(admission.issue, { admission, job });
          outstanding -= 1;
        });
      const run = (action: ImplementationAction, admission: Start, observedJob?: Status) =>
        Effect.gen(function* () {
          const result = yield* runner
            .run(action, admission, !(yield* store.read()).paused, observedJob)
            .pipe(
              Effect.catch((error) =>
                Effect.logWarning('Implementation outcome remains uncertain', {
                  id: action.id,
                  operation: error.operation,
                }).pipe(Effect.as({ kind: 'pending' as const }))
              )
            );
          if (result.kind !== 'pending') {
            yield* updateAction(action.id, result);
            yield* notifyObservation();
          }
        });
      const runningById = new Map(
        records.flatMap(({ state, action }) =>
          state === 'running' && isImplementation(action) ? [[action.id, action] as const] : []
        )
      );
      const refresh = Effect.forEach(
        refreshJobs ? admissions : [],
        (admission) =>
          Effect.gen(function* () {
            const action = admission.actionId ? runningById.get(admission.actionId) : undefined;
            const publication = action
              ? yield* runner.readPublication(action).pipe(
                  Effect.catch((error) =>
                    Effect.logWarning('Accepted publication is unavailable', {
                      id: action.id,
                      operation: error.operation,
                    }).pipe(Effect.as(undefined))
                  )
                )
              : undefined;
            if (action && publication) yield* updateAction(action.id, publication);
            const job = yield* observeJob(admission).pipe(
              Effect.catch((error) =>
                Effect.logWarning('Admission observation remains unavailable', {
                  issue: admission.issue,
                  operation: error.operation,
                }).pipe(Effect.as(undefined))
              )
            );
            yield* recordObservation(admission, job);
            if (action && job && !publication) yield* run(action, admission, job);
          }),
        { concurrency: 4, discard: true }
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
      const queued = Effect.scoped(
        Effect.gen(function* () {
          const scope = yield* Effect.scope;
          const published = new Set(
            records.filter((record) => record.state === 'published').map(({ action }) => action.id)
          );
          const remaining = new Map(
            records.flatMap(({ state, action }) =>
              state === 'queued' &&
              isImplementation(action) &&
              action.dependsOn.every((id) => published.has(id))
                ? [[action.id, { action, included: includedIssues(action) }] as const]
                : []
            )
          );
          const nextReady = queueAccess.withPermits(1)(
            Effect.gen(function* () {
              while (remaining.size) {
                const change = observationChanged;
                const current = yield* snapshot();
                if (hasCapacity(current)) {
                  const unknown = unobservedIssues(current);
                  for (const [id, candidate] of remaining) {
                    if (candidate.included.some((issue) => unknown.has(issue))) continue;
                    remaining.delete(id);
                    return candidate;
                  }
                }
                if (change !== observationChanged) continue;
                if (!outstanding) return undefined;
                yield* Deferred.await(change);
              }
              return undefined;
            })
          );
          const launches: Fiber.Fiber<void, Unavailable>[] = [];
          const worker = Effect.gen(function* () {
            for (;;) {
              const candidate = yield* nextReady;
              if (!candidate) return;
              const { action, included } = candidate;
              const resolved = yield* runner.resolve(action).pipe(
                Effect.catch((error) =>
                  Effect.logWarning('Action base observation failed', {
                    id: action.id,
                    operation: error.operation,
                  }).pipe(Effect.as({ kind: 'blocked' as const }))
                )
              );
              if (resolved.kind === 'failed') yield* updateAction(action.id, resolved);
              if (resolved.kind !== 'resolved') continue;
              const admission = yield* reservations.withPermits(1)(
                Effect.gen(function* () {
                  const current = yield* snapshot();
                  const unknown = unobservedIssues(current);
                  if (
                    !hasCapacity(current) ||
                    included.some((issue) => unknown.has(issue)) ||
                    locallyBlocked(
                      included,
                      filterRebasedCiWait(current.jobs, action, current.state.actions ?? [])
                    ) ||
                    !(yield* reserve(resolved.command, current))
                  )
                    return undefined;
                  return (yield* store.read()).admissions.find(
                    (candidate) => candidate.actionId === action.id
                  );
                })
              );
              if (admission)
                launches.push(yield* run(action, admission).pipe(Effect.forkIn(scope)));
            }
          });
          // Waiters share a snapshot scan. Only workers for concrete preflight
          // candidates run, while durable admissions can launch independently.
          yield* Effect.all(
            Array.from({ length: Math.min(remaining.size, 4) }, () => worker),
            {
              concurrency: 4,
              discard: true,
            }
          );
          yield* Fiber.joinAll(launches);
        })
      );
      const rebases = Effect.scoped(
        Effect.gen(function* () {
          const deferred = new Set<string>();
          const active = new Map<string, Fiber.Fiber<void, Unavailable>>();
          const done = yield* Queue.unbounded<string>();
          const advance = (candidate: PendingRebase, plan: readonly ActionRecord[]) =>
            Effect.gen(function* () {
              const { action } = candidate;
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
              if (outcome.kind !== 'checkpoint') return yield* updateAction(action.id, outcome);
              const progress = outcome.progress;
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
                const { branch, target } = progress.comparison;
                if (
                  progress.phase === 'pinned' &&
                  actions.some(
                    (record) =>
                      record.state === 'running' &&
                      record.action.kind === 'rebase' &&
                      record.action.id !== action.id &&
                      record.progress !== undefined &&
                      (record.progress.comparison.branch === branch ||
                        record.progress.comparison.branch === target ||
                        record.progress.comparison.target === branch)
                  )
                ) {
                  deferred.add(action.id);
                  return;
                }
                if (
                  yield* store.save({
                    ...current,
                    revision: current.revision + 1,
                    actions: actions.map((record) =>
                      record.action.id === action.id
                        ? { action, state: 'running' as const, progress }
                        : record
                    ),
                  })
                )
                  return;
              }
            });
          for (;;) {
            const state = yield* store.read();
            const plan = state.actions ?? [];
            if (!state.paused && active.size < 4) {
              const published = new Set(
                plan.filter((record) => record.state === 'published').map(({ action }) => action.id)
              );
              const candidates = plan.filter((record): record is PendingRebase => {
                const { state, action } = record;
                return (
                  action.kind === 'rebase' &&
                  (state === 'queued' || state === 'running') &&
                  !active.has(action.id) &&
                  !deferred.has(action.id) &&
                  action.dependsOn.every((id) => published.has(id))
                );
              });
              for (const candidate of candidates.slice(0, 4 - active.size)) {
                const { action } = candidate;
                const fiber = yield* advance(candidate, plan).pipe(
                  Effect.ensuring(Queue.offer(done, action.id).pipe(Effect.asVoid)),
                  Effect.forkScoped
                );
                active.set(action.id, fiber);
              }
            }
            if (!active.size) return;
            const finished = yield* Queue.take(done);
            const fiber = active.get(finished);
            if (fiber) yield* Fiber.join(fiber);
            active.delete(finished);
          }
        })
      );
      yield* Effect.all([refresh, queued, released, rebases], {
        concurrency: 'unbounded',
        discard: true,
      });
    });
}
