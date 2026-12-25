import { Effect } from 'effect';
import { expect, it } from 'vitest';
import { BoardCommands, BoardStore, makeBoard } from '../src/capabilities/board/index.js';
import { Time, Unavailable } from '../src/capabilities/job/index.js';
import type { ScheduleSnapshot } from '../src/capabilities/observe/index.js';
import { controlledBoardStore } from './fixtures/board-store.js';
import { parkedSnapshot, pullObservation } from './fixtures/v2.js';
import { capabilityTests } from './helpers/tags.js';

function createBoard(options: {
  initial: ScheduleSnapshot;
  now: () => number;
  store?: BoardStore;
}) {
  return Effect.runPromise(
    makeBoard({ scopeId: 'idle-board', epoch: 'epoch-1', initial: options.initial }).pipe(
      Effect.provideService(BoardStore, options.store ?? controlledBoardStore()),
      Effect.provideService(BoardCommands, {
        execute: () => Effect.succeed({ state: 'succeeded', result: null, reasons: [] }),
      }),
      Effect.provideService(Time, { now: () => Effect.sync(options.now) })
    )
  );
}

/** One scheduler pass over the same job, as the observation store records it. */
function confirmedAt(at: number): ScheduleSnapshot {
  const snapshot = parkedSnapshot(pullObservation(100, { linkedIssues: [1] }), true);
  return {
    ...snapshot,
    observations: {
      ...snapshot.observations,
      jobsObservedAt: at,
      items: {
        'job:parked-owner': { generation: at, sequence: at, attemptedAt: at, observedAt: at },
      },
    },
  };
}

it(
  'keeps the revision and dates the confirmation while an idle factory only confirms its jobs',
  capabilityTests,
  async () => {
    let clock = 20_000,
      saves = 0,
      notified = 0;
    const store = controlledBoardStore();
    const board = await createBoard({
      initial: confirmedAt(20_000),
      now: () => clock,
      store: {
        ...store,
        save: (record, expected) => {
          saves++;
          return store.save(record, expected);
        },
      },
    });
    const first = board.snapshot();
    board.subscribe(() => notified++);
    saves = 0;

    for (clock = 21_000; clock <= 30_000; clock += 1000)
      await Effect.runPromise(board.publish(confirmedAt(clock)));

    expect(board.snapshot()).toEqual(first);
    expect(board.changes(first.cursor)).toEqual({ kind: 'unchanged', cursor: first.cursor });
    expect({ saves, notified }).toEqual({ saves: 0, notified: 0 });
    expect(board.observedAt()).toBe('1970-01-01T00:00:30.000Z');

    // The first real change after the idle period is a revision of its own.
    const idle = confirmedAt(clock);
    await Effect.runPromise(board.publish({ ...idle, state: { ...idle.state, paused: false } }));
    expect(board.snapshot().meta.factory.paused).toBe(false);
    expect(board.snapshot().entities.sources['source:factory'].observedAt).toBe(
      '1970-01-01T00:00:31.000Z'
    );
    expect({ saves, notified }).toEqual({ saves: 1, notified: 1 });
  }
);

it('does not date a board that could not be saved', capabilityTests, async () => {
  const store = controlledBoardStore();
  let failing = false;
  const board = await createBoard({
    initial: confirmedAt(20_000),
    now: () => 20_000,
    store: {
      ...store,
      save: (record, expected) =>
        failing
          ? Effect.fail(new Unavailable({ operation: 'save', cause: 'disk full' }))
          : store.save(record, expected),
    },
  });
  const changed = confirmedAt(21_000);
  const resumed = { ...changed, state: { ...changed.state, paused: false } };
  failing = true;
  await Effect.runPromise(Effect.exit(board.publish(resumed)));
  expect(board.snapshot().meta.factory.paused).toBe(true);
  expect(board.observedAt()).toBe('1970-01-01T00:00:20.000Z');

  failing = false;
  await Effect.runPromise(board.publish(resumed));
  expect(board.snapshot().meta.factory.paused).toBe(false);
  expect(board.observedAt()).toBe('1970-01-01T00:00:21.000Z');
});

it('makes one revision for a job that keeps failing the same way', capabilityTests, async () => {
  const failedAt = (at: number, error: string): ScheduleSnapshot => {
    const snapshot = confirmedAt(at);
    const item = { generation: at, sequence: at, attemptedAt: at, observedAt: 20_000 };
    return {
      ...snapshot,
      observations: {
        ...snapshot.observations,
        items: { 'job:parked-owner': { ...item, failedAt: at, error } },
      },
    };
  };
  const board = await createBoard({ initial: confirmedAt(20_000), now: () => 20_000 });
  const healthy = board.snapshot().cursor;
  await Effect.runPromise(board.publish(failedAt(21_000, 'T3 unreachable')));
  const failing = board.snapshot().cursor;
  expect(failing).not.toBe(healthy);
  await Effect.runPromise(board.publish(failedAt(22_000, 'T3 unreachable')));
  expect(board.snapshot().cursor).toBe(failing);
  await Effect.runPromise(board.publish(failedAt(23_000, 'T3 rejected the token')));
  expect(board.snapshot().cursor).not.toBe(failing);
});

it('stops dating the confirmation when job passes stall', capabilityTests, async () => {
  const board = await createBoard({ initial: confirmedAt(20_000), now: () => 20_000 });
  await Effect.runPromise(board.publish(confirmedAt(21_000)));
  await Effect.runPromise(board.publish(confirmedAt(21_000)));
  expect(board.observedAt()).toBe('1970-01-01T00:00:21.000Z');
});

it(
  'withdraws an expired planner assessment although nothing but the clock moved',
  capabilityTests,
  async () => {
    let clock = 20_000;
    const assessed = (): ScheduleSnapshot => ({
      state: { revision: 0, paused: false, concurrency: 2, allowance: 4, admissions: [] },
      jobs: [],
      localWork: [],
      observations: { state: 'current', stale: false, jobsObservedAt: clock },
      planningActivity: {
        assessment: { outcome: 'no-eligible', startedAt: 19_000, observedAt: 20_000 },
      },
    });
    const board = await createBoard({ initial: assessed(), now: () => clock });
    const reasons = () => board.snapshot().meta.activity?.admissionReasons.map(({ code }) => code);
    expect(reasons()).toContain('planner-no-eligible');

    clock += 240_001;
    await Effect.runPromise(board.publish(assessed()));
    expect(reasons()).toContain('planner-not-assessed');
    expect(reasons()).not.toContain('planner-no-eligible');
  }
);
