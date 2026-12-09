import { Effect } from 'effect';
import { expect, it } from 'vitest';
import {
  initialScheduleState,
  type AutomaticDeadlineFailure,
  type PlanningNotice,
  type PlanningSafetyStore,
} from '../../src/capabilities/plan/index.js';

function sampleFailure(attemptId: string, failedAt: number): AutomaticDeadlineFailure {
  return {
    attemptId,
    code: 'model-deadline',
    message: 'Model deadline exceeded',
    attemptStartedAt: failedAt - 25,
    modelHandedOffAt: failedAt - 15,
    deadline: failedAt - 5,
    failedAt,
    attemptElapsedMs: 25,
    modelElapsedMs: 15,
    threadId: `planner-${attemptId}`,
    runId: `run-${attemptId}`,
  };
}

export function planningSafetyContract(
  name: string,
  setup: () => Promise<{
    store: PlanningSafetyStore;
    reopen: () => PlanningSafetyStore;
    close: () => Promise<void>;
  }>
) {
  it(`${name}: reads initial empty state and commits failure, notice, and schedule atomically across reopen`, async () => {
    const fixture = await setup();
    try {
      const failure = sampleFailure('attempt/first', 100);
      expect(await Effect.runPromise(fixture.store.read(failure.attemptId))).toEqual({
        state: {
          version: 0,
          consecutiveModelDeadlineFailures: 0,
          currentNoticeId: null,
        },
        schedule: initialScheduleState,
        currentNotice: null,
        displayedNotice: null,
        pendingNoticeCount: 0,
        failureRecorded: false,
        successRecorded: false,
      });

      const notice: PlanningNotice = {
        id: 'notice-1',
        version: 1,
        createdAt: 100,
        acknowledgedAt: null,
        failures: [failure],
      };
      const pausedSchedule = { ...initialScheduleState, revision: 0, paused: true };
      const nextState = {
        version: 1,
        consecutiveModelDeadlineFailures: 1,
        currentNoticeId: notice.id,
      };
      expect(
        await Effect.runPromise(
          fixture.store.commit({
            expectedVersion: 0,
            expectedScheduleRevision: -1,
            state: nextState,
            notice,
            failure,
            schedule: pausedSchedule,
          })
        )
      ).toBe('saved');

      expect(await Effect.runPromise(fixture.reopen().read(failure.attemptId))).toEqual({
        state: nextState,
        schedule: pausedSchedule,
        currentNotice: notice,
        displayedNotice: notice,
        pendingNoticeCount: 1,
        failureRecorded: true,
        successRecorded: false,
      });
    } finally {
      await fixture.close();
    }
  });

  it(`${name}: returns duplicate before stale revision checks for recorded failure and accepted outcomes`, async () => {
    const fixture = await setup();
    try {
      const failure = sampleFailure('attempt/fail', 200);
      const notice: PlanningNotice = {
        id: 'notice-dup',
        version: 1,
        createdAt: 200,
        acknowledgedAt: null,
        failures: [failure],
      };
      const pausedSchedule = { ...initialScheduleState, revision: 0, paused: true };
      const recordFailure = {
        expectedVersion: 0,
        expectedScheduleRevision: -1,
        state: {
          version: 1,
          consecutiveModelDeadlineFailures: 1,
          currentNoticeId: notice.id,
        },
        notice,
        failure,
        schedule: pausedSchedule,
      };
      const recordAccept = {
        expectedVersion: 1,
        expectedScheduleRevision: 0,
        state: {
          version: 2,
          consecutiveModelDeadlineFailures: 0,
          currentNoticeId: null,
        },
        acceptedAttemptId: 'attempt/accepted',
      };

      expect(await Effect.runPromise(fixture.store.commit(recordFailure))).toBe('saved');
      expect(await Effect.runPromise(fixture.store.commit(recordAccept))).toBe('saved');

      const reopened = fixture.reopen();
      expect(await Effect.runPromise(reopened.commit(recordFailure))).toBe('duplicate');
      expect(await Effect.runPromise(reopened.commit(recordAccept))).toBe('duplicate');
      expect(await Effect.runPromise(reopened.read('attempt/accepted'))).toMatchObject({
        state: recordAccept.state,
        failureRecorded: false,
        successRecorded: true,
      });
    } finally {
      await fixture.close();
    }
  });

  it.each([
    {
      label: 'state version',
      expectedVersion: 0,
      expectedScheduleRevision: 0,
      expectedNoticeVersion: 1,
    },
    {
      label: 'schedule revision',
      expectedVersion: 1,
      expectedScheduleRevision: -1,
      expectedNoticeVersion: 1,
    },
    {
      label: 'notice version',
      expectedVersion: 1,
      expectedScheduleRevision: 0,
      expectedNoticeVersion: 0,
    },
  ])(
    `${name}: rejects stale $label without modifying saved state`,
    async ({ expectedVersion, expectedScheduleRevision, expectedNoticeVersion }) => {
      const fixture = await setup();
      try {
        const failure = sampleFailure('attempt/conflict', 300);
        const notice: PlanningNotice = {
          id: 'notice-conflict',
          version: 1,
          createdAt: 300,
          acknowledgedAt: null,
          failures: [failure],
        };
        const pausedSchedule = { ...initialScheduleState, revision: 0, paused: true };
        const savedState = {
          version: 1,
          consecutiveModelDeadlineFailures: 1,
          currentNoticeId: notice.id,
        };
        expect(
          await Effect.runPromise(
            fixture.store.commit({
              expectedVersion: 0,
              expectedScheduleRevision: -1,
              state: savedState,
              notice,
              failure,
              schedule: pausedSchedule,
            })
          )
        ).toBe('saved');

        expect(
          await Effect.runPromise(
            fixture.reopen().commit({
              expectedVersion,
              expectedScheduleRevision,
              expectedNoticeVersion,
              state: { ...savedState, version: 2 },
              notice: { ...notice, version: 2, acknowledgedAt: 350 },
            })
          )
        ).toBe('conflict');

        expect(await Effect.runPromise(fixture.reopen().read())).toMatchObject({
          state: savedState,
          schedule: pausedSchedule,
          currentNotice: notice,
          displayedNotice: notice,
          pendingNoticeCount: 1,
        });
      } finally {
        await fixture.close();
      }
    }
  );

  it(`${name}: orders displayed notice by oldest pending notice and falls back to latest acknowledged`, async () => {
    const fixture = await setup();
    try {
      const f1 = sampleFailure('attempt/n1', 100);
      const n1: PlanningNotice = {
        id: 'n1',
        version: 1,
        createdAt: 100,
        acknowledgedAt: null,
        failures: [f1],
      };
      const f2 = sampleFailure('attempt/n2', 200);
      const n2: PlanningNotice = {
        id: 'n2',
        version: 1,
        createdAt: 200,
        acknowledgedAt: null,
        failures: [f2],
      };

      expect(
        await Effect.runPromise(
          fixture.store.commit({
            expectedVersion: 0,
            expectedScheduleRevision: -1,
            state: { version: 1, consecutiveModelDeadlineFailures: 1, currentNoticeId: 'n1' },
            notice: n1,
            failure: f1,
          })
        )
      ).toBe('saved');
      expect(
        await Effect.runPromise(
          fixture.store.commit({
            expectedVersion: 1,
            expectedScheduleRevision: -1,
            state: { version: 2, consecutiveModelDeadlineFailures: 1, currentNoticeId: 'n2' },
            notice: n2,
            failure: f2,
          })
        )
      ).toBe('saved');

      const beforeAck = await Effect.runPromise(fixture.reopen().read());
      expect(beforeAck.pendingNoticeCount).toBe(2);
      expect(beforeAck.displayedNotice?.id).toBe('n1');

      expect(
        await Effect.runPromise(
          fixture.store.commit({
            expectedVersion: 2,
            expectedScheduleRevision: -1,
            expectedNoticeVersion: 1,
            state: { version: 3, consecutiveModelDeadlineFailures: 1, currentNoticeId: 'n2' },
            notice: { ...n1, version: 2, acknowledgedAt: 300 },
          })
        )
      ).toBe('saved');
      const afterFirstAck = await Effect.runPromise(fixture.reopen().read());
      expect(afterFirstAck.pendingNoticeCount).toBe(1);
      expect(afterFirstAck.displayedNotice?.id).toBe('n2');

      expect(
        await Effect.runPromise(
          fixture.store.commit({
            expectedVersion: 3,
            expectedScheduleRevision: -1,
            expectedNoticeVersion: 1,
            state: { version: 4, consecutiveModelDeadlineFailures: 0, currentNoticeId: null },
            notice: { ...n2, version: 2, acknowledgedAt: 400 },
          })
        )
      ).toBe('saved');
      const afterAllAck = await Effect.runPromise(fixture.reopen().read());
      expect(afterAllAck.pendingNoticeCount).toBe(0);
      expect(afterAllAck.displayedNotice?.id).toBe('n2');
      expect(afterAllAck.displayedNotice?.acknowledgedAt).toBe(400);
    } finally {
      await fixture.close();
    }
  });
}
