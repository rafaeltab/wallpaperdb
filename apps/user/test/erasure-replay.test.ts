import { Effect, Fiber, Layer } from 'effect';
import { TestClock } from 'effect/testing';
import { describe, expect, it } from 'vitest';
import { Database } from '../src/adapters/database/index.js';
import {
  erasureResultsLayer,
  erasuresLayer,
  replayErasures,
} from '../src/adapters/erasure/index.js';
import {
  type ErasureCommand,
  ErasureCommands,
  type ErasureFailure,
  ErasureLedger,
  ErasureLedgerHistory,
  ErasureResults,
  Erasures,
  IdentityDeletion,
  type LedgerEntry,
} from '../src/capabilities/erasure/index.js';
import { ProfileStore } from '../src/capabilities/profile/index.js';
import { erasureDatabase } from './helpers/erasure-database.js';
import { drivenAdapterIntegrationTests } from './helpers/tags.js';

const DAY = 86_400_000;
const start = new Date('2040-02-01T00:00:00.000Z');
const daysBefore = (days: number) => new Date(start.getTime() - days * DAY);
const entry = (profileId: string): LedgerEntry => ({ profileId, startedAt: daysBefore(3) });
const tick = Effect.promise(() => new Promise((resolve) => setImmediate(resolve)));

type ReplayEnv = Database | Erasures | ErasureResults | ErasureLedgerHistory;

describe('erasure replay after a restore', drivenAdapterIntegrationTests, () => {
  const database = erasureDatabase();

  async function replays(entries: readonly LedgerEntry[], { createdAt = daysBefore(100) } = {}) {
    const db = await database.runtime().runPromise(Database);
    const sent: ErasureCommand[] = [];
    const recorded: LedgerEntry[] = [];
    const deps = Layer.mergeAll(
      Layer.succeed(Database, db),
      Layer.succeed(IdentityDeletion, { delete: () => Effect.void }),
      Layer.succeed(ErasureLedger, {
        record: (item) =>
          Effect.sync(() => {
            recorded.push(item);
          }),
      }),
      Layer.succeed(ErasureCommands, {
        send: (command) =>
          Effect.sync(() => {
            sent.push(command);
          }),
      }),
      Layer.succeed(ErasureLedgerHistory, {
        read: () => Effect.succeed({ createdAt, entries }),
      })
    );
    const layer = Layer.merge(erasuresLayer, erasureResultsLayer).pipe(Layer.provideMerge(deps));
    const confirmAll = Effect.gen(function* () {
      const erasures = yield* Erasures;
      const results = yield* ErasureResults;
      yield* erasures.sendDue();
      for (const command of sent.splice(0)) {
        const { id: commandId, target } = command;
        yield* results.confirmed(
          target === 'wallpapers'
            ? { commandId, target, deletedWallpapers: 2 }
            : { commandId, target }
        );
      }
    });
    /** Runs the replay, stepping while waiting until the fiber finishes. */
    const run = (restoredTo: Date, step: Effect.Effect<unknown, ErasureFailure, ReplayEnv>) =>
      Effect.runPromise(
        Effect.gen(function* () {
          yield* TestClock.setTime(start.getTime());
          let done = false;
          const running = yield* Effect.forkChild(
            replayErasures(restoredTo).pipe(
              Effect.ensuring(
                Effect.sync(() => {
                  done = true;
                })
              )
            )
          );
          while (!done) {
            yield* step;
            yield* tick;
          }
          return yield* Fiber.join(running);
        }).pipe(Effect.provide(Layer.merge(layer, TestClock.layer())))
      );
    const runWithClock = <A>(at: Date, effect: Effect.Effect<A, ErasureFailure, ReplayEnv>) =>
      Effect.runPromise(
        Effect.gen(function* () {
          yield* TestClock.setTime(at.getTime());
          return yield* effect;
        }).pipe(Effect.provide(Layer.merge(layer, TestClock.layer())))
      );
    return {
      sent,
      recorded,
      confirmAll,
      run,
      runWithClock,
      isErased: (profileId: string) =>
        database.run(ProfileStore.use((store) => store.isErased(profileId))),
    };
  }

  it('erases every User in the ledger once and waits until both services confirmed', async () => {
    const test = await replays([entry('first'), entry('second'), entry('first')]);
    const dispatched: ErasureCommand[] = [];
    const outcome = await test.run(
      daysBefore(1),
      Effect.gen(function* () {
        const erasures = yield* Erasures;
        const results = yield* ErasureResults;
        yield* erasures.sendDue();
        const batch = test.sent.splice(0);
        dispatched.push(...batch);
        for (const { id: commandId, target } of batch)
          yield* results.confirmed(
            target === 'wallpapers'
              ? { commandId, target, deletedWallpapers: 0 }
              : { commandId, target }
          );
        yield* TestClock.adjust(1_000);
      })
    );
    expect(dispatched).toHaveLength(4);
    expect(outcome).toEqual({ _tag: 'Replayed', erasures: 2 });
    expect(await test.isErased('first')).toBe(true);
    expect(await test.isErased('second')).toBe(true);
    await test.runWithClock(
      new Date(start.getTime() + 60_000),
      Erasures.use((e) => e.recordDue())
    );
    expect(test.recorded).toEqual(expect.arrayContaining([entry('first'), entry('second')]));
    expect(test.recorded).toHaveLength(2);
  });

  it('gives an existing fence another 14 days without changing a completed receipt', async () => {
    const test = await replays([entry('owner')]);
    const token = await test.runWithClock(
      daysBefore(13),
      Effect.gen(function* () {
        const erasures = yield* Erasures;
        const outcome = yield* erasures.request({ profileId: 'owner' });
        if (outcome._tag !== 'Accepted') throw new Error(outcome.reason);
        yield* erasures.recordDue();
        yield* erasures.deleteIdentities();
        yield* test.confirmAll;
        yield* erasures.recordDue();
        return outcome.receiptToken;
      })
    );
    const before = await test.runWithClock(
      daysBefore(13),
      Erasures.use((e) => e.receipt(token))
    );
    expect(before).toMatchObject({ deletedWallpapers: 4, completedAt: daysBefore(13) });

    await test.run(daysBefore(1), test.confirmAll.pipe(Effect.andThen(TestClock.adjust(1_000))));
    await test.runWithClock(
      new Date(start.getTime() + 60_000),
      Erasures.use((e) => e.recordDue())
    );
    expect(
      await test.runWithClock(
        daysBefore(13),
        Erasures.use((e) => e.receipt(token))
      )
    ).toEqual(before);

    await test.runWithClock(
      daysBefore(-13.9),
      Erasures.use((e) => e.removeExpired())
    );
    expect(await test.isErased('owner')).toBe(true);
    await test.runWithClock(
      daysBefore(-14.1),
      Erasures.use((e) => e.removeExpired())
    );
    expect(await test.isErased('owner')).toBe(false);
  });

  it('never shortens a fence by a replay', async () => {
    const test = await replays([entry('owner')]);
    // Identity confirmed 1 day after start -> expiresAt is start + 15d, longer than replay's 14d.
    await test.runWithClock(
      daysBefore(-1),
      Effect.gen(function* () {
        const erasures = yield* Erasures;
        yield* erasures.identityDeleted('owner');
        yield* erasures.recordDue();
        yield* erasures.deleteIdentities();
      })
    );
    await test.run(daysBefore(1), test.confirmAll.pipe(Effect.andThen(TestClock.adjust(1_000))));
    await test.runWithClock(
      new Date(start.getTime() + 60_000),
      Erasures.use((e) => e.recordDue())
    );
    await test.runWithClock(
      daysBefore(-14.5),
      Erasures.use((e) => e.removeExpired())
    );
    expect(await test.isErased('owner')).toBe(true);
    await test.runWithClock(
      daysBefore(-15.1),
      Erasures.use((e) => e.removeExpired())
    );
    expect(await test.isErased('owner')).toBe(false);
  });

  it('makes the waiting commands of an open erasure due again by a replay', async () => {
    const test = await replays([entry('owner')]);
    const thirtySecondsBefore = new Date(start.getTime() - 30_000);
    await test.runWithClock(
      thirtySecondsBefore,
      Effect.gen(function* () {
        const erasures = yield* Erasures;
        yield* erasures.identityDeleted('owner');
        yield* erasures.recordDue();
        // Initial commands are postponed by 60s (to start + 30s), so they are not due at start.
        yield* erasures.sendDue();
      })
    );
    const postponedIds = test.sent.splice(0).map(({ id }) => id);
    expect(postponedIds).toHaveLength(2);
    const dispatchedAtStart: string[] = [];
    await test.run(
      daysBefore(1),
      Effect.gen(function* () {
        const erasures = yield* Erasures;
        const results = yield* ErasureResults;
        yield* erasures.sendDue();
        const batch = test.sent.splice(0);
        if (batch.length) {
          dispatchedAtStart.push(...batch.map(({ id }) => id));
          for (const { id: commandId, target } of batch)
            yield* results.confirmed(
              target === 'wallpapers'
                ? { commandId, target, deletedWallpapers: 0 }
                : { commandId, target }
            );
        }
        if (dispatchedAtStart.length >= 4) yield* TestClock.adjust(1_000);
      })
    );
    expect(dispatchedAtStart).toHaveLength(4);
    expect(dispatchedAtStart).toEqual(expect.arrayContaining(postponedIds));
  });

  it('gives up after 10 minutes and says what is left, and can run again', async () => {
    const test = await replays([entry('owner')]);
    expect(
      await test.run(
        daysBefore(1),
        Effect.gen(function* () {
          yield* Erasures.use((e) => e.sendDue());
          if (test.sent.length >= 2) yield* TestClock.adjust(10_000);
        })
      )
    ).toEqual({
      _tag: 'Unfinished',
      erasures: 1,
      openCommands: 2,
    });
    test.sent.splice(0);
    expect(
      await test.run(daysBefore(1), test.confirmAll.pipe(Effect.andThen(TestClock.adjust(1_000))))
    ).toEqual({ _tag: 'Replayed', erasures: 1 });
  });

  it('succeeds at once when nobody was erased', async () => {
    expect(await (await replays([])).run(daysBefore(1), Effect.void)).toEqual({
      _tag: 'Replayed',
      erasures: 0,
    });
  });

  it.each([
    ['restored-to-future', new Date(start.getTime() + 60_000), daysBefore(100)],
    ['restored-too-far-back', new Date(daysBefore(20).getTime() - 60_000), daysBefore(100)],
    ['ledger-too-new', daysBefore(2), new Date(daysBefore(2).getTime() + 1)],
  ])('refuses with %s and erases nothing', async (reason, restoredTo, createdAt) => {
    const test = await replays([entry('owner')], { createdAt });
    expect(await test.run(restoredTo, Effect.void)).toEqual({ _tag: 'Refused', reason });
    expect(await test.isErased('owner')).toBe(false);
  });

  it.each([
    ['now', start, daysBefore(100)],
    ['20 days ago', new Date(daysBefore(20).getTime() + 1), daysBefore(100)],
    ['the moment that the ledger was made', daysBefore(2), daysBefore(2)],
  ])('accepts a restore to %s', async (_moment, restoredTo, createdAt) => {
    expect(await (await replays([], { createdAt })).run(restoredTo, Effect.void)).toMatchObject({
      _tag: 'Replayed',
    });
  });
});
