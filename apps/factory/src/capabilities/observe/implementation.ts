import { Effect, Layer, Semaphore, Option } from 'effect';
import { Time, attemptIntent, type Control, type ResumeAction, type Status } from '../job/index.js';
import {
  Reporting,
  Observations,
  ObservationStore,
  ObservationSource,
  LocalSnapshot,
  observationStaleAfterMs,
} from './contract.js';
export const ObservationsLive = Layer.effect(
  Observations,
  Effect.gen(function* () {
    const store = yield* ObservationStore;
    const source = yield* ObservationSource;
    const local = yield* LocalSnapshot;
    const time = yield* Time;
    const reporting = Option.getOrUndefined(yield* Effect.serviceOption(Reporting));
    const lock = yield* Semaphore.make(1);
    let refreshActive = false;
    return {
      snapshot: () =>
        Effect.gen(function* () {
          const value = yield* store.read();
          const now = yield* time.now();
          return { ...dated(value, now), refreshActive };
        }),
      schedule: () =>
        Effect.gen(function* () {
          const { state, entries } = yield* local.read();
          const retained = yield* store.read();
          const now = yield* time.now();
          const jobs = entries.map(({ intent, control }): Status => {
            if (!intent) return { kind: 'empty' };
            const prior = retained.jobs?.find(
              (value): value is Extract<Status, { kind: 'job' }> =>
                value.kind === 'job' && value.intent.id === intent.id
            );
            const { delivery, resume } = prior ?? {};
            const eligibleResume = projectResume(resume, control);
            return {
              ...(prior ?? { kind: 'job' as const, execution: { kind: 'ambiguous' as const } }),
              intent: {
                ...intent,
                branch: attemptIntent(intent, control.restart?.index ?? 0).branch,
              },
              elapsedMs: Math.max(0, now - intent.createdAt),
              prerequisite: control.cancelled ? undefined : control.prerequisite,
              delivery:
                delivery && control.cancelled
                  ? { ...delivery, activity: 'cancelled', active: false, ready: false }
                  : delivery,
              resume: eligibleResume,
            };
          });
          return {
            state,
            jobs,
            observations: { ...dated(retained, now), refreshActive },
            recoveries: retained.recoveries,
            localWork: entries,
            relationships: retained.facts?.issues.map((i) => ({
              issue: i.number,
              blockers: i.blockers,
            })),
          };
        }),
      refresh: () =>
        Effect.gen(function* () {
          const startedAt = yield* time.now();
          yield* store.refresh({ startedAt });
          yield* Effect.sync(() => {
            refreshActive = true;
          });
          const generation = reporting ? yield* reporting.begin() : 0;
          let sequence = 0;
          yield* source
            .read(
              reporting
                ? (item) =>
                    Effect.gen(function* () {
                      const at = yield* time.now();
                      yield* reporting.enqueue(generation, [{ ...item, sequence: ++sequence, at }]);
                    })
                : undefined
            )
            .pipe(
              Effect.flatMap((facts) =>
                Effect.flatMap(time.now(), (observedAt) =>
                  store.refresh({
                    startedAt,
                    observedAt,
                    facts,
                    generation: reporting ? generation : undefined,
                  })
                )
              ),
              Effect.catch((error) =>
                Effect.flatMap(time.now(), (failedAt) =>
                  store.refresh({
                    startedAt,
                    failedAt,
                    error: error.operation,
                    generation: reporting ? generation : undefined,
                  })
                )
              )
            );
          if (reporting) yield* reporting.flush();
        }).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              refreshActive = false;
            })
          ),
          lock.withPermits(1),
          Effect.withSpan('factory.observations.refresh')
        ),
    } satisfies Observations;
  })
);

function projectResume(
  resume: ResumeAction | undefined,
  control: Control
): ResumeAction | undefined {
  const valid =
    resume &&
    ('revision' in resume
      ? resume.revision === control.revision
      : resume.questionId === control.parked?.question.id && resume.index === control.parked.index);
  return !control.cancelled && valid ? resume : undefined;
}

function dated(value: import('./contract.js').ObservationState, now: number) {
  const loading =
    value.startedAt !== undefined &&
    value.startedAt > Math.max(value.observedAt ?? -1, value.failedAt ?? -1);
  const state: 'loading' | 'error' | 'initial' | 'stale' | 'current' = loading
    ? 'loading'
    : value.error
      ? 'error'
      : value.observedAt === undefined
        ? 'initial'
        : now - value.observedAt > observationStaleAfterMs
          ? 'stale'
          : 'current';
  const ageMs = value.observedAt === undefined ? undefined : Math.max(0, now - value.observedAt);
  return { ...value, state, ageMs, stale: ageMs !== undefined && ageMs > observationStaleAfterMs };
}
