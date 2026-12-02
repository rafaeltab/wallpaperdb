import { Effect } from 'effect';
import type { Start, Unavailable } from '../job/index.js';
import type { ActionRecord } from './action-contract.js';
import { failAction } from './action-plan.js';
import type { ActionRunner } from './action-runner.js';
import type { ScheduleStatus, ScheduleStore } from './contract.js';
import { locallyBlocked } from './implementation.js';

export function actionScheduler({
  store,
  runner,
  status,
  reserve,
  hasCapacity,
}: {
  store: ScheduleStore;
  runner: ActionRunner;
  status: () => Effect.Effect<ScheduleStatus, Unavailable>;
  reserve: (command: Start, snapshot: ScheduleStatus) => Effect.Effect<boolean, Unavailable>;
  hasCapacity: (snapshot: ScheduleStatus) => boolean;
}) {
  const updateAction = (
    id: string,
    result:
      | Extract<ActionRecord, { state: 'published' }>['result']
      | { reason: string; release?: boolean }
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
        if (
          yield* store.save({
            ...state,
            revision: state.revision + 1,
            actions: next,
            admissions:
              'release' in result && result.release
                ? state.admissions.filter((admission) => admission.actionId !== id)
                : state.admissions,
          })
        )
          return;
      }
    });
  return () =>
    Effect.gen(function* () {
      let snapshot = yield* status();
      for (const record of snapshot.state.actions ?? []) {
        if (
          record.state !== 'queued' ||
          !hasCapacity(snapshot) ||
          snapshot.state.cycle?.selected?.length
        )
          continue;
        if (
          !record.action.dependsOn.every((id) =>
            snapshot.state.actions?.some(
              (dependency) => dependency.action.id === id && dependency.state === 'published'
            )
          )
        )
          continue;
        const resolved = yield* runner.resolve(record.action).pipe(
          Effect.catch((error) =>
            Effect.logWarning('Action base observation failed', {
              id: record.action.id,
              operation: error.operation,
            }).pipe(Effect.as({ kind: 'blocked' as const }))
          )
        );
        if (resolved.kind === 'failed') yield* updateAction(record.action.id, resolved);
        if (
          resolved.kind === 'resolved' &&
          !locallyBlocked(resolved.command.includeCodeFromIssues ?? [], snapshot.jobs)
        )
          yield* reserve(resolved.command, snapshot);
        snapshot = yield* status();
      }
      yield* Effect.forEach(
        (snapshot.state.actions ?? []).filter((record) => record.state === 'running'),
        ({ action }) =>
          Effect.gen(function* () {
            const admission = snapshot.state.admissions.find(
              (candidate) => candidate.actionId === action.id
            );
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
        { concurrency: 4, discard: true }
      );
    });
}
