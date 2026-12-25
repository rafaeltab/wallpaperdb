import { it } from '@effect/vitest';
import { Effect, Layer } from 'effect';
import { TestClock } from 'effect/testing';
import { describe, expect } from 'vitest';
import { tombstoneSweepLayer } from '../src/adapters/tombstone-sweep/index.js';
import {
  ProjectCatalogue,
  ProjectionStore,
  projectionLayer,
} from '../src/capabilities/projection/index.js';
import {
  TombstoneRetention,
  TombstoneStore,
  TombstonesUnavailable,
  tombstoneRetentionLayer,
} from '../src/capabilities/tombstones/index.js';
import { ControlledProfiles } from './helpers/controlled-profiles.js';
import { profileTombstoneContract } from './helpers/profile-tombstone-contract.js';
import { capabilityTests, drivingAdapterUnitTests } from './helpers/tags.js';

describe('Profile tombstones', capabilityTests, () => {
  profileTombstoneContract(
    Effect.gen(function* () {
      const store = new ControlledProfiles();
      const services = yield* Layer.build(
        Layer.merge(projectionLayer, tombstoneRetentionLayer).pipe(
          Layer.provide(
            Layer.merge(Layer.succeed(ProjectionStore, store), Layer.succeed(TombstoneStore, store))
          )
        )
      );
      return {
        ...(yield* Effect.all({ project: ProjectCatalogue, retention: TombstoneRetention }).pipe(
          Effect.provide(services)
        )),
        read: (id: string) => store.read(id),
      };
    })
  );
});

describe('Tombstone sweep schedule', drivingAdapterUnitTests, () => {
  it.effect('sweeps at startup and every hour, also after a sweep that failed', () =>
    Effect.gen(function* () {
      let sweeps = 0;
      const retention = TombstoneRetention.of({
        sweep: () =>
          Effect.suspend(() => {
            sweeps++;
            if (sweeps === 1)
              return Effect.fail(new TombstonesUnavailable({ cause: 'controlled outage' }));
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
