import { Effect, Layer, Option } from 'effect';
import { Time, Unavailable } from '../job/index.js';
import {
  StartupPermissions,
  Attempts,
  AttemptStore,
  Plan,
  IPlanner,
  type PlanningAttempt,
  type PlannerOwnership,
} from './contract.js';

export const AttemptsLive = Layer.effect(
  Attempts,
  Effect.gen(function* () {
    const store = yield* AttemptStore;
    const plan = yield* Plan;
    const planner = yield* IPlanner;
    const time = yield* Time;
    const permissions = Option.getOrUndefined(yield* Effect.serviceOption(StartupPermissions));
    const conflict = () =>
      Effect.fail(new Unavailable({ operation: 'attempt-conflict', cause: null }));
    const save = (attempt: PlanningAttempt) =>
      store.save(attempt).pipe(Effect.flatMap((saved) => (saved ? Effect.void : conflict())));
    const pending = () => store.pending();
    return {
      pending,
      submit: (id) =>
        Effect.gen(function* () {
          if (permissions?.automationBlocked) return { kind: 'permissions-blocked' as const };
          const startedAt = yield* time.now();
          const existing = yield* pending();
          if (existing) return { kind: 'busy' as const, id: existing.id };
          // A bound worker can finish after a deadline. Reconcile it before deciding busy.
          const ownership = yield* planner.ownership();
          if (ownership && !ownership.retired) {
            const known = yield* store.get(ownership.requestId);
            return known
              ? { kind: 'busy' as const, id: known.id }
              : {
                  kind: 'blocked' as const,
                  requestId: ownership.requestId,
                  reason: ownership.run
                    ? ('outstanding' as const)
                    : ('reconciliation-required' as const),
                };
          }
          const attempt: PlanningAttempt = {
            id,
            revision: 0,
            startedAt,
            // Retain the old storage shape without inventing a model deadline.
            deadline: 0,
            phase: 'discovery',
          };
          const created = yield* store.create(attempt);
          if (created) return { kind: 'accepted' as const, id: attempt.id };
          const winner = yield* store.pending();
          const same = winner ?? (yield* store.get(id));
          return same ? { kind: 'busy' as const, id: same.id } : { kind: 'conflict' as const };
        }),
      observe: (id) =>
        Effect.gen(function* () {
          const attempt = yield* store.get(id);
          if (!attempt) return undefined;
          const ownership = yield* planner.ownership(false, id);
          const launch = ownership?.requestId === id ? ownership : undefined;
          const now = yield* time.now();
          return {
            ...attempt,
            deadline: launch?.deadline ?? null,
            phase: observedPhase(attempt.phase, launch),
            elapsedMs: Math.max(0, (attempt.finishedAt ?? now) - attempt.startedAt),
            launch,
          };
        }),
      execute: (id) =>
        Effect.gen(function* () {
          if (permissions?.automationBlocked) return;
          const attempt = yield* store.get(id);
          if (!attempt || attempt.finishedAt !== undefined) return;
          const operation = Effect.gen(function* () {
            const result = yield* plan.preview({
              requestId: id,
              attemptStartedAt: attempt.startedAt,
              progress: (phase) =>
                Effect.gen(function* () {
                  const current = yield* store.get(id);
                  if (!current) return yield* conflict();
                  yield* save({ ...current, revision: current.revision + 1, phase });
                }),
            });
            const current = yield* store.get(id);
            if (!current) return yield* conflict();
            if (result.kind === 'paused') {
              yield* save({
                ...current,
                revision: current.revision + 1,
                phase: 'failed',
                finishedAt: yield* time.now(),
                detail: 'Planning is paused. No model was launched.',
              });
              return;
            }
            yield* save({
              ...current,
              revision: current.revision + 1,
              phase: 'succeeded',
              finishedAt: yield* time.now(),
              result: {
                kind: result.kind,
                selected: result.selected,
                rejected: result.rejected,
                input: {
                  issues: result.input.issues.map(
                    ({ number, title, blockers, parents, recovery }) => ({
                      number,
                      title,
                      blockers,
                      parents,
                      recovery,
                    })
                  ),
                },
              },
            });
          });
          yield* operation.pipe(
            Effect.catch((error) =>
              Effect.gen(function* () {
                const current = yield* store.get(id);
                if (!current) return yield* conflict();
                const ownership = yield* planner.ownership(false, id);
                yield* save({
                  ...current,
                  revision: current.revision + 1,
                  phase: 'failed',
                  finishedAt: yield* time.now(),
                  detail:
                    error.operation === 'model-deadline'
                      ? deadlineDetail(ownership?.requestId === id ? ownership : undefined)
                      : ownership?.requestId === id && ownership.detail
                        ? ownership.detail
                        : 'Planning dependency failed. No implementation dispatched.',
                });
              })
            )
          );
        }).pipe(Effect.withSpan('factory.planning.attempt')),
    };
  })
);

function observedPhase(savedPhase: PlanningAttempt['phase'], launch: PlannerOwnership | undefined) {
  if (savedPhase !== 'discovery' || !launch) return savedPhase;
  if (launch.phase === 'succeeded' || launch.phase === 'failed') return savedPhase;
  return launch.phase ?? (launch.run ? 'running' : 'uncertain');
}

function deadlineDetail(ownership?: PlannerOwnership) {
  if (ownership && !ownership.retired) {
    return ownership.run
      ? 'Model deadline exceeded. The bound advisory run remains outstanding; observe it before retrying.'
      : 'Model deadline exceeded after launch intent. Operator reconciliation is required before retrying the uncertain launch.';
  }
  return 'Model deadline exceeded. No validated proposal is available; no implementation was dispatched.';
}
