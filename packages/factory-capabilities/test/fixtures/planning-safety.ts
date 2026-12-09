import { Effect, Layer } from 'effect';
import {
  initialScheduleState,
  type PlanningNotice,
  PlanningSafety,
  type PlanningSafetySnapshot,
  type PlanningSafetyState,
  type PlanningSafetyStore,
  type ScheduleState,
  ScheduleStore,
} from '../../src/capabilities/plan/index.js';
import { Unavailable } from '../../src/capabilities/job/index.js';

export function controlledSafetyStore(initial?: {
  schedule?: ScheduleState;
  conflictNext?: number;
}) {
  let state: PlanningSafetyState = {
    version: 0,
    consecutiveModelDeadlineFailures: 0,
    currentNoticeId: null,
  };
  let schedule: ScheduleState = initial?.schedule ?? initialScheduleState;
  const notices = new Map<string, PlanningNotice>();
  const recordedFailures = new Set<string>();
  const recordedSuccesses = new Set<string>();
  let remainingConflicts = initial?.conflictNext ?? 0;

  const store: PlanningSafetyStore = {
    read: (attemptId) =>
      Effect.sync(() => {
        const all = [...notices.values()];
        const pending = all.filter((notice) => notice.acknowledgedAt === null);
        const currentNotice = state.currentNoticeId
          ? (notices.get(state.currentNoticeId) ?? null)
          : null;
        return {
          state,
          schedule,
          currentNotice,
          displayedNotice: pending[0] ?? all.at(-1) ?? null,
          pendingNoticeCount: pending.length,
          failureRecorded: attemptId ? recordedFailures.has(attemptId) : false,
          successRecorded: attemptId ? recordedSuccesses.has(attemptId) : false,
        } satisfies PlanningSafetySnapshot;
      }),
    commit: (update) =>
      Effect.sync(() => {
        const attemptId = update.failure?.attemptId ?? update.acceptedAttemptId;
        if (attemptId && (recordedFailures.has(attemptId) || recordedSuccesses.has(attemptId))) {
          return 'duplicate' as const;
        }
        if (remainingConflicts > 0) {
          remainingConflicts--;
          return 'conflict' as const;
        }
        if (
          update.expectedVersion !== state.version ||
          update.expectedScheduleRevision !== schedule.revision
        )
          return 'conflict' as const;
        if (update.notice) {
          const existing = notices.get(update.notice.id);
          if ((existing?.version ?? undefined) !== update.expectedNoticeVersion)
            return 'conflict' as const;
          notices.set(update.notice.id, update.notice);
        }
        if (update.failure) recordedFailures.add(update.failure.attemptId);
        if (update.acceptedAttemptId) recordedSuccesses.add(update.acceptedAttemptId);
        state = update.state;
        if (update.schedule) schedule = update.schedule;
        return 'saved' as const;
      }),
  };
  return {
    store,
    setConflicts(count: number) {
      remainingConflicts = count;
    },
  };
}

// These scheduler fixtures have no model ownership. Fail unexpected safety workflows;
// the real timeout, notice and acknowledgement policy is exercised through startup/HTTP.
export const controlledPlanningSafetyLayer = Layer.effect(
  PlanningSafety,
  Effect.gen(function* () {
    const schedule = yield* ScheduleStore;
    const unexpected = () =>
      Effect.fail(new Unavailable({ operation: 'unexpected-planning-safety-call', cause: null }));
    return {
      status: unexpected,
      mayLaunch: unexpected,
      failed: unexpected,
      accepted: unexpected,
      acknowledge: unexpected,
      configure: (command) =>
        Effect.gen(function* () {
          const current = yield* schedule.read();
          if (current.revision !== command.revision) return 'conflict' as const;
          return (yield* schedule.save({
            ...current,
            ...command,
            revision: current.revision + 1,
            controlsRevision: current.revision + 1,
          }))
            ? ('saved' as const)
            : ('conflict' as const);
        }),
    };
  })
);
