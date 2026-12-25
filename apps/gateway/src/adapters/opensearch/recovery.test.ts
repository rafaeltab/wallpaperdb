import { expect, it } from '@effect/vitest';
import { Effect, Fiber } from 'effect';
import { TestClock } from 'effect/testing';
import { describe } from 'vitest';
import { drivenAdapterUnitTests } from '../../../test/helpers/tags.js';
import { storageRecovery } from './recovery.js';

describe('Storage recovery', drivenAdapterUnitTests, () => {
  it.effect('holds changes only while storage is down', () =>
    Effect.gen(function* () {
      let down = true;
      const recovery = storageRecovery(
        Effect.suspend(() => (down ? Effect.fail('down') : Effect.void))
      );
      yield* recovery.recovered;
      yield* recovery.failed;
      const held = yield* Effect.forkChild(recovery.recovered);
      yield* TestClock.adjust('5 seconds');
      expect(held.pollUnsafe()).toBeUndefined();
      down = false;
      yield* TestClock.adjust('1 second');
      yield* Fiber.join(held);
      yield* recovery.recovered;
    })
  );

  it.effect('lets a change try again when storage stays down', () =>
    Effect.gen(function* () {
      const recovery = storageRecovery(Effect.fail('down'));
      yield* recovery.failed;
      const held = yield* Effect.forkChild(recovery.recovered);
      yield* TestClock.adjust('19 seconds');
      expect(held.pollUnsafe()).toBeUndefined();
      yield* TestClock.adjust('1 second');
      yield* Fiber.join(held);
    })
  );
});
