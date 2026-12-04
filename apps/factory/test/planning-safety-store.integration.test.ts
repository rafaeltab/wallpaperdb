import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Effect } from 'effect';
import { expect, it } from 'vitest';
import { sqlitePlanningSafety } from '../src/adapters/store/index.js';
import {
  initialScheduleState,
  type AutomaticDeadlineFailure,
} from '../src/capabilities/plan/index.js';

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

it('rolls back the deadline journal when the schedule append fails and allows a retry', async () => {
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
});

it('returns duplicate before stale revisions for both recorded outcomes', async () => {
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
});

it.each([
  { expectedVersion: 0, expectedScheduleRevision: 0, expectedNoticeVersion: 1 },
  { expectedVersion: 1, expectedScheduleRevision: -1, expectedNoticeVersion: 1 },
  { expectedVersion: 1, expectedScheduleRevision: 0, expectedNoticeVersion: 0 },
])('rejects stale journal revisions %j without changing the saved notice', async (revisions) => {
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
});
