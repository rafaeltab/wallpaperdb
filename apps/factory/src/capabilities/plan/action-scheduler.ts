import { Effect, Semaphore } from 'effect';
import type { Start, Status, Unavailable } from '../job/index.js';
import type { ActionRecord } from './action-contract.js';
import { failAction } from './action-plan.js';
import type { ActionRunner } from './action-runner.js';
import type { ScheduleStatus, ScheduleStore } from './contract.js';
import { locallyBlocked } from './implementation.js';

export function actionScheduler({
  store,
  runner,
  reserve,
  hasCapacity,
}: {
  store: ScheduleStore;
  runner: ActionRunner;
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
  return (observed: ScheduleStatus, reconcileRunning: boolean) =>
    Effect.gen(function* () {
      const reservations = yield* Semaphore.make(1);
      const jobsByIssue = new Map(
        observed.state.admissions.map((admission, index) => [
          admission.issue,
          { admission, job: observed.jobs[index] },
        ])
      );
      const claim = (command: Start) =>
        reservations.withPermits(1)(
          Effect.gen(function* () {
            const state = yield* store.read();
            const jobs = state.admissions.map((admission): Status => {
              const previous = jobsByIssue.get(admission.issue);
              return previous?.admission.actionId === admission.actionId &&
                previous?.admission.generation === admission.generation &&
                previous?.job
                ? previous.job
                : { kind: 'empty' };
            });
            const snapshot = { ...observed, state, jobs };
            const included = command.includeCodeFromIssues ?? [];
            const unobservedPrerequisite = state.admissions.some(
              (admission, index) =>
                included.includes(admission.issue) && jobs[index]?.kind !== 'job'
            );
            if (
              state.cycle?.selected?.length ||
              unobservedPrerequisite ||
              locallyBlocked(included, jobs) ||
              !(yield* reserve(command, snapshot))
            )
              return undefined;
            return (yield* store.read()).admissions.find(
              (admission) => admission.actionId === command.actionId
            );
          })
        );
      yield* Effect.forEach(
        observed.state.actions ?? [],
        (record) =>
          Effect.gen(function* () {
            const { action } = record;
            let admission = observed.state.admissions.find(
              (candidate) => candidate.actionId === action.id
            );
            if (record.state === 'queued') {
              if (!hasCapacity(observed) || observed.state.cycle?.selected?.length) return;
              if (
                !action.dependsOn.every((id) =>
                  observed.state.actions?.some(
                    (dependency) => dependency.action.id === id && dependency.state === 'published'
                  )
                )
              )
                return;
              const resolved = yield* runner.resolve(action).pipe(
                Effect.catch((error) =>
                  Effect.logWarning('Action base observation failed', {
                    id: action.id,
                    operation: error.operation,
                  }).pipe(Effect.as({ kind: 'blocked' as const }))
                )
              );
              if (resolved.kind === 'failed') yield* updateAction(action.id, resolved);
              if (resolved.kind !== 'resolved') return;
              admission = yield* claim(resolved.command);
              if (!admission) return;
            } else if (record.state !== 'running' || !reconcileRunning) return;
            if (!admission) {
              yield* updateAction(action.id, { reason: 'Implementation admission was released' });
              return;
            }
            const result = yield* runner.run(action, admission, !(yield* store.read()).paused).pipe(
              Effect.catch((error) =>
                Effect.logWarning('Implementation outcome remains uncertain', {
                  id: action.id,
                  operation: error.operation,
                }).pipe(Effect.as({ kind: 'pending' as const }))
              )
            );
            if (result.kind !== 'pending') yield* updateAction(action.id, result);
          }),
        { concurrency: 'unbounded', discard: true }
      );
    });
}
