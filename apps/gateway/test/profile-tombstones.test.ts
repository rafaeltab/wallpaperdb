import { it } from '@effect/vitest';
import { Effect, Layer } from 'effect';
import { TestClock } from 'effect/testing';
import { describe, expect } from 'vitest';
import { tombstoneSweepLayer } from '../src/adapters/tombstone-sweep/index.js';
import { TombstoneRetention, TombstonesUnavailable } from '../src/capabilities/tombstones/index.js';
import { projectionDsl } from './dsl/projection.js';
import { profileTombstoneContract } from './helpers/profile-tombstone-contract.js';
import { capabilityTests, drivingAdapterUnitTests } from './helpers/tags.js';

describe('Profile tombstones', capabilityTests, () => {
  profileTombstoneContract(projectionDsl.controlledProfileTombstones());
});

describe('Tombstone sweep schedule', drivingAdapterUnitTests, () => {
  it.effect('sweeps at startup and every hour, also after a sweep that failed', () =>
    Effect.gen(function* () {
      let sweeps = 0;
      const retention = TombstoneRetention.of({
        sweep: () =>
          Effect.suspend(() => {
            sweeps++;
            if (sweeps === 1) {
              return Effect.fail(new TombstonesUnavailable({ cause: 'controlled outage' }));
            }
            return sweeps === 2 ? Effect.die('controlled defect') : Effect.succeed(0);
          }),
      });
      yield* Layer.build(
        tombstoneSweepLayer.pipe(Layer.provide(Layer.succeed(TombstoneRetention, retention)))
      );

      yield* TestClock.adjust(0);
      expect(sweeps).toBe(1);
      yield* TestClock.adjust('59 minutes');
      expect(sweeps).toBe(1);
      yield* TestClock.adjust('1 minute');
      expect(sweeps).toBe(2);
      yield* TestClock.adjust('1 hour');
      expect(sweeps).toBe(3);
    })
  );
});
