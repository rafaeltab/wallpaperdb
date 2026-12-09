import { Effect } from 'effect';
import { expect, it } from 'vitest';
import {
  BoardCommands,
  BoardStore,
  makeBoard,
  type BoardRecord,
} from '../src/capabilities/board/index.js';
import { Time } from '../src/capabilities/job/index.js';
import type { ScheduleSnapshot } from '../src/capabilities/observe/index.js';
import { capabilityTests } from './helpers/tags.js';

it(
  'keeps the durable winner and its replay history when another board saves first at startup',
  capabilityTests,
  async () => {
    const initial: ScheduleSnapshot = {
      state: { revision: 0, paused: true, concurrency: 1, allowance: 3, admissions: [] },
      jobs: [],
      localWork: [],
      observations: { state: 'initial', stale: false },
    };
    const latest = { ...initial, state: { ...initial.state, revision: 1, concurrency: 2 } };
    let saved: BoardRecord | undefined;
    const store: BoardStore = {
      read: () => Effect.sync(() => saved),
      save: (record, expectedCursor) =>
        Effect.sync(() => {
          if ((saved?.snapshot.cursor ?? null) !== expectedCursor) return false;
          saved = record;
          return true;
        }),
      command: () => Effect.succeed(undefined),
      accept: () => Effect.die('Unexpected command acceptance'),
      claim: () => Effect.die('Unexpected command claim'),
      finish: () => Effect.die('Unexpected command completion'),
      interruptPending: () => Effect.void,
      planBasis: () => Effect.succeed(undefined),
    };
    const start = (boardStore: BoardStore, epoch: string, input: ScheduleSnapshot) =>
      makeBoard({ scopeId: 'startup-race', epoch, initial: input }).pipe(
        Effect.provideService(BoardStore, boardStore),
        Effect.provideService(BoardCommands, {
          execute: () => Effect.die('Unexpected command execution'),
        }),
        Effect.provideService(Time, { now: () => Effect.succeed(1000) })
      );

    const writes: (string | null)[] = [];
    const competing = await Effect.runPromise(
      start(
        {
          ...store,
          save: (record, expectedCursor) =>
            Effect.gen(function* () {
              writes.push(expectedCursor);
              // Let the winner publish after the competing producer's empty read.
              if (writes.length === 1) {
                const winner = yield* start(store, 'winner', initial);
                yield* winner.publish(latest);
              }
              return yield* store.save(record, expectedCursor);
            }),
        },
        'competing',
        latest
      )
    );

    expect(writes).toEqual([null]);
    const durable = await Effect.runPromise(store.read());
    if (!durable) throw new Error('Missing durable winner');
    expect(durable.history).toHaveLength(1);
    expect(competing.snapshot()).toEqual(durable.snapshot);
    expect(competing.changes(durable.history[0].fromCursor)).toMatchObject({
      kind: 'changes',
      batches: durable.history,
      hasMore: false,
    });
  }
);
