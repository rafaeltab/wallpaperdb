import { Effect, Fiber, Layer } from 'effect';
import { TestClock } from 'effect/testing';
import { describe, expect, it } from 'vitest';
import {
  type ErasureFailure,
  ErasureLedgerHistory,
  ErasureReplay,
  ErasureStore,
  erasureReplayLayer,
  type LedgerEntry,
} from '../src/capabilities/erasure/index.js';
import { controlledErasures } from './helpers/erasures.js';
import { capabilityTests } from './helpers/tags.js';

const DAY = 86_400_000;
const start = new Date('2040-02-01T00:00:00.000Z');
const daysBefore = (days: number) => new Date(start.getTime() - days * DAY);
const entry = (profileId: string): LedgerEntry => ({ profileId, startedAt: daysBefore(3) });

function replays(entries: readonly LedgerEntry[], { createdAt = daysBefore(100) } = {}) {
  const controlled = controlledErasures();
  const { store } = controlled;
  const layer = erasureReplayLayer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(ErasureStore, store),
        Layer.succeed(ErasureLedgerHistory, {
          read: () => Effect.succeed({ createdAt, entries }),
        })
      )
    )
  );
  const confirmAll = Effect.gen(function* () {
    for (;;) {
      const command = yield* store.claimCommand(new Date(start.getTime() + DAY), daysBefore(-2));
      if (!command) return;
      const { id: commandId, target } = command;
      yield* store.confirmCommand(
        target === 'wallpapers'
          ? { commandId, target, deletedWallpapers: 0 }
          : { commandId, target },
        start
      );
    }
  });
  /** Runs the replay while the clock moves on by the given time. */
  const run = (restoredTo: Date, whileWaiting: Effect.Effect<unknown, ErasureFailure>) =>
    Effect.runPromise(
      Effect.gen(function* () {
        yield* TestClock.setTime(start.getTime());
        const replay = yield* ErasureReplay;
        const running = yield* Effect.forkChild(replay.run(restoredTo));
        yield* TestClock.adjust(1);
        yield* whileWaiting;
        return yield* Fiber.join(running);
      }).pipe(Effect.provide(Layer.merge(layer, TestClock.layer())))
    );
  return { ...controlled, confirmAll, run };
}

describe('erasure replay after a restore', capabilityTests, () => {
  it('erases every User in the ledger once and waits until both services confirmed', async () => {
    const test = replays([entry('first'), entry('second'), entry('first')]);
    const outcome = await test.run(
      daysBefore(1),
      Effect.gen(function* () {
        expect(yield* test.store.openCommands(['first', 'second'])).toBe(4);
        yield* test.confirmAll;
        yield* TestClock.adjust(1_000);
      })
    );
    expect(outcome).toEqual({ _tag: 'Replayed', erasures: 2 });
    expect(await test.isErased('first')).toBe(true);
    expect(await test.isErased('second')).toBe(true);
  });

  it('gives an existing fence another 14 days', async () => {
    const test = replays([entry('owner')]);
    const run = Effect.runPromise;
    await run(test.store.begin('owner', daysBefore(13)));
    await run(test.store.confirmIdentityDeletion('owner', daysBefore(13), daysBefore(-1)));
    await test.run(daysBefore(1), test.confirmAll.pipe(Effect.andThen(TestClock.adjust(1_000))));
    const closing = await run(test.store.claimLedgerEntry(start, start));
    if (!closing) throw new Error('fixture entry missing');
    await run(test.store.ledgerEntryStored(closing, start, start));
    await run(test.store.removeExpired(daysBefore(-13.9), start));
    expect(await test.isErased('owner')).toBe(true);
    await run(test.store.removeExpired(daysBefore(-14.1), start));
    expect(await test.isErased('owner')).toBe(false);
  });

  it('gives up after 10 minutes and says what is left, and can run again', async () => {
    const test = replays([entry('owner')]);
    expect(await test.run(daysBefore(1), TestClock.adjust(601_000))).toEqual({
      _tag: 'Unfinished',
      erasures: 1,
      openCommands: 2,
    });
    expect(
      await test.run(daysBefore(1), test.confirmAll.pipe(Effect.andThen(TestClock.adjust(1_000))))
    ).toEqual({ _tag: 'Replayed', erasures: 1 });
  });

  it('succeeds at once when nobody was erased', async () => {
    expect(await replays([]).run(daysBefore(1), Effect.void)).toEqual({
      _tag: 'Replayed',
      erasures: 0,
    });
  });

  it.each([
    ['restored-to-future', new Date(start.getTime() + 60_000), daysBefore(100)],
    ['restored-too-far-back', new Date(daysBefore(20).getTime() - 60_000), daysBefore(100)],
    ['ledger-too-new', daysBefore(2), new Date(daysBefore(2).getTime() + 1)],
  ])('refuses with %s and erases nothing', async (reason, restoredTo, createdAt) => {
    const test = replays([entry('owner')], { createdAt });
    expect(await test.run(restoredTo, Effect.void)).toEqual({ _tag: 'Refused', reason });
    expect(await test.isErased('owner')).toBe(false);
  });

  it.each([
    ['now', start, daysBefore(100)],
    ['20 days ago', new Date(daysBefore(20).getTime() + 1), daysBefore(100)],
    ['the moment that the ledger was made', daysBefore(2), daysBefore(2)],
  ])('accepts a restore to %s', async (_moment, restoredTo, createdAt) => {
    expect(await replays([], { createdAt }).run(restoredTo, Effect.void)).toMatchObject({
      _tag: 'Replayed',
    });
  });
});
