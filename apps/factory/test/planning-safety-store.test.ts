import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Effect, Layer } from 'effect';
import { describe, expect, it } from 'vitest';
import { Time } from '@wallpaperdb/factory-capabilities/job';
import { fileScheduleStore, sqlitePlanningSafety } from '../src/adapters/store/index.js';
import {
  initialScheduleState,
  PlanningSafety,
  PlanningSafetyLive,
  PlanningSafetyStore,
  type AutomaticDeadlineFailure,
} from '@wallpaperdb/factory-capabilities/plan';
import {
  drivenAdapterIntegrationTests,
  planningSafetyContract,
} from '@wallpaperdb/factory-test-fixtures';

const failure: AutomaticDeadlineFailure = {
  attemptId: 'attempt/failure',
  code: 'model-deadline',
  message: 'Model deadline exceeded',
  attemptStartedAt: 0,
  modelHandedOffAt: 10,
  deadline: 20,
  failedAt: 25,
  attemptElapsedMs: 25,
  modelElapsedMs: 15,
  threadId: 'planner',
  runId: 'run',
};
const initialState = {
  version: 0,
  consecutiveModelDeadlineFailures: 0,
  currentNoticeId: null,
};
const notice = {
  id: 'notice',
  version: 1,
  createdAt: 25,
  acknowledgedAt: null,
  failures: [failure],
};
const pause = { ...initialScheduleState, revision: 0, paused: true };
const recordDeadline = {
  expectedVersion: 0,
  expectedScheduleRevision: -1,
  state: {
    version: 1,
    consecutiveModelDeadlineFailures: 1,
    currentNoticeId: notice.id,
  },
  notice,
  failure,
  schedule: pause,
};

it(
  'rolls back the deadline journal when the schedule append fails and allows a retry',
  drivenAdapterIntegrationTests,
  async () => {
    const directory = await mkdtemp(join(tmpdir(), 'factory-planning-safety-'));
    try {
      const store = sqlitePlanningSafety(directory);
      await expect(
        Effect.runPromise(store.commit({ ...recordDeadline, schedule: { ...pause, revision: 1 } }))
      ).rejects.toMatchObject({
        _tag: 'Unavailable',
        operation: 'planning-safety-store',
        cause: { message: 'Invalid schedule revision' },
      });

      const reopened = sqlitePlanningSafety(directory);
      expect(await Effect.runPromise(reopened.read(failure.attemptId))).toEqual({
        state: initialState,
        schedule: initialScheduleState,
        currentNotice: null,
        displayedNotice: null,
        pendingNoticeCount: 0,
        failureRecorded: false,
        successRecorded: false,
      });
      expect(await Effect.runPromise(reopened.commit(recordDeadline))).toBe('saved');
      expect(await Effect.runPromise(store.read(failure.attemptId))).toEqual({
        state: recordDeadline.state,
        schedule: pause,
        currentNotice: notice,
        displayedNotice: notice,
        pendingNoticeCount: 1,
        failureRecorded: true,
        successRecorded: false,
      });
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }
);

it(
  'returns duplicate before stale revisions for both recorded outcomes',
  drivenAdapterIntegrationTests,
  async () => {
    const directory = await mkdtemp(join(tmpdir(), 'factory-planning-safety-duplicate-'));
    try {
      const store = sqlitePlanningSafety(directory);
      const acceptedAttemptId = 'attempt/accepted';
      const accept = {
        expectedVersion: 1,
        expectedScheduleRevision: 0,
        state: { ...initialState, version: 2 },
        acceptedAttemptId,
      };
      expect(await Effect.runPromise(store.commit(recordDeadline))).toBe('saved');
      expect(await Effect.runPromise(store.commit(accept))).toBe('saved');
      expect(await Effect.runPromise(store.commit(recordDeadline))).toBe('duplicate');
      expect(await Effect.runPromise(store.commit(accept))).toBe('duplicate');
      expect(await Effect.runPromise(store.read(acceptedAttemptId))).toMatchObject({
        state: accept.state,
        failureRecorded: false,
        successRecorded: true,
      });
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }
);

it.each([
  { expectedVersion: 0, expectedScheduleRevision: 0, expectedNoticeVersion: 1 },
  { expectedVersion: 1, expectedScheduleRevision: -1, expectedNoticeVersion: 1 },
  { expectedVersion: 1, expectedScheduleRevision: 0, expectedNoticeVersion: 0 },
])(
  'rejects stale journal revisions %j without changing the saved notice',
  drivenAdapterIntegrationTests,
  async (revisions) => {
    const directory = await mkdtemp(join(tmpdir(), 'factory-planning-safety-conflict-'));
    try {
      const store = sqlitePlanningSafety(directory);
      expect(await Effect.runPromise(store.commit(recordDeadline))).toBe('saved');
      expect(
        await Effect.runPromise(
          store.commit({
            ...revisions,
            state: { ...recordDeadline.state, version: 2 },
            notice: { ...notice, version: 2, acknowledgedAt: 30 },
          })
        )
      ).toBe('conflict');
      expect(await Effect.runPromise(store.read())).toMatchObject({
        state: recordDeadline.state,
        schedule: pause,
        currentNotice: notice,
        displayedNotice: notice,
        pendingNoticeCount: 1,
      });
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }
);

it(
  'keeps a competing schedule write when an acknowledged resume loses its revision',
  drivenAdapterIntegrationTests,
  async () => {
    const directory = await mkdtemp(join(tmpdir(), 'factory-planning-resume-race-'));
    try {
      const store = sqlitePlanningSafety(directory);
      const schedule = fileScheduleStore(directory);
      let resumeWrites = 0;
      const competingStore: PlanningSafetyStore = {
        ...store,
        commit: (change) =>
          Effect.gen(function* () {
            if (change.schedule?.paused !== false) return yield* store.commit(change);
            resumeWrites += 1;
            if (resumeWrites === 1) {
              const before = yield* store.read();
              const revision = before.schedule.revision + 1;
              expect(
                yield* schedule.save({
                  ...before.schedule,
                  revision,
                  controlsRevision: revision,
                  allowance: 9,
                })
              ).toBe(true);
            }
            return yield* store.commit(change);
          }),
      };
      const live = PlanningSafetyLive.pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.succeed(PlanningSafetyStore, competingStore),
            Layer.succeed(Time, { now: () => Effect.succeed(100) })
          )
        )
      );
      await Effect.runPromise(
        Effect.gen(function* () {
          const safety = yield* PlanningSafety;
          for (const attemptId of ['first', 'second', 'third']) {
            yield* safety.failed({ ...failure, attemptId });
          }
          const exhausted = yield* store.read();
          const notice = exhausted.currentNotice;
          if (!notice) throw new Error('Missing notice after three deadlines');
          expect(exhausted.state.consecutiveModelDeadlineFailures).toBe(3);
          expect(exhausted.schedule.paused).toBe(true);
          expect(
            yield* safety.configure({
              revision: exhausted.schedule.revision - 1,
              concurrency: 2,
              allowance: 4,
              paused: false,
            })
          ).toBe('conflict');
          expect(resumeWrites).toBe(0);
          expect(yield* store.read()).toEqual(exhausted);
          expect(yield* safety.acknowledge({ id: notice.id, version: notice.version })).toBe(
            'saved'
          );

          const before = yield* store.read();
          expect(
            yield* safety.configure({
              revision: before.schedule.revision,
              concurrency: 2,
              allowance: 4,
              paused: false,
            })
          ).toBe('conflict');
          expect(resumeWrites).toBe(1);
          const retained = yield* store.read();
          expect(retained.schedule).toEqual({
            ...before.schedule,
            revision: before.schedule.revision + 1,
            controlsRevision: before.schedule.revision + 1,
            allowance: 9,
          });
          expect(retained.state).toEqual(before.state);
          expect(retained.currentNotice).toEqual(before.currentNotice);
        }).pipe(Effect.provide(live))
      );
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }
);

describe('SQLite planning safety store contract', drivenAdapterIntegrationTests, () => {
  planningSafetyContract('sqlite planning safety store', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'factory-planning-safety-contract-'));
    return {
      store: sqlitePlanningSafety(directory),
      reopen: () => sqlitePlanningSafety(directory),
      close: () => rm(directory, { recursive: true, force: true }),
    };
  });
});
