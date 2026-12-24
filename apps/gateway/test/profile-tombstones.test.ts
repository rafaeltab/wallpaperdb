import { it } from '@effect/vitest';
import { DateTime, Effect, Layer } from 'effect';
import { TestClock } from 'effect/testing';
import { describe, expect } from 'vitest';
import { tombstoneSweepLayer } from '../src/adapters/tombstone-sweep/index.js';
import type { Profile } from '../src/capabilities/catalogue/index.js';
import {
  ProjectCatalogue,
  type ProjectionChange,
  ProjectionStore,
  type ProjectionWrite,
  projectionLayer,
} from '../src/capabilities/projection/index.js';
import {
  TombstoneRetention,
  TombstoneStore,
  TombstonesUnavailable,
  tombstoneRetentionLayer,
} from '../src/capabilities/tombstones/index.js';
import { profileTombstoneContract } from './helpers/profile-tombstone-contract.js';
import { capabilityTests, drivingAdapterUnitTests } from './helpers/tags.js';

type Tombstone = { readonly version: number; readonly storedAt: string };

class ControlledStore implements ProjectionStore, TombstoneStore {
  private readonly documents = new Map<string, Profile | Tombstone>();
  apply = Effect.fn('test.profiles.apply')(function* (
    this: ControlledStore,
    change: ProjectionChange
  ): Effect.fn.Return<ProjectionWrite> {
    if (change._tag !== 'ProfilePublished' && change._tag !== 'ProfileDeleted')
      return { _tag: 'Rejected' };
    const [id, document] =
      change._tag === 'ProfilePublished'
        ? [change.profile.id, change.profile]
        : [
            change.profileId,
            { version: change.version, storedAt: DateTime.formatIso(yield* DateTime.now) },
          ];
    if ((this.documents.get(id)?.version ?? 0) >= document.version) return { _tag: 'Unchanged' };
    this.documents.set(id, document);
    return { _tag: 'Applied' };
  });
  removeStoredUntil(instant: string) {
    return Effect.sync(() => {
      const expired = [...this.documents].filter(
        ([, document]) => 'storedAt' in document && document.storedAt <= instant
      );
      for (const [id] of expired) this.documents.delete(id);
      return expired.length;
    });
  }
  read(id: string): Effect.Effect<Profile | null> {
    return Effect.sync(() => {
      const document = this.documents.get(id);
      return document === undefined || 'storedAt' in document ? null : document;
    });
  }
}

describe('Profile tombstones', capabilityTests, () => {
  profileTombstoneContract(
    Effect.gen(function* () {
      const store = new ControlledStore();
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
