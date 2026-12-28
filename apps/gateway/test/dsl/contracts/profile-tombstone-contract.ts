import { it } from '@effect/vitest';
import { Effect, type Scope } from 'effect';
import { TestClock } from 'effect/testing';
import type { ScopedCatalogueDsl } from '../catalogue-dsl.js';
import { buildVersionedProfile } from '../domain/catalogue.js';

/** Cases every store of Profiles and their tombstones must satisfy. Each case gets an empty store. */
export function profileTombstoneContract(
  acquire: Effect.Effect<ScopedCatalogueDsl, never, Scope.Scope>
) {
  it.effect('does not restore a deleted Profile from redelivered snapshots', () =>
    Effect.gen(function* () {
      const dsl = yield* acquire;
      yield* dsl.publishProfile(buildVersionedProfile('erased', 2));
      dsl.expectCompleted(yield* dsl.eraseProfile('erased', 3));
      yield* dsl.expectProfileAbsent('erased');
      for (const version of [1, 2, 3]) {
        dsl.expectIgnored(yield* dsl.publishProfile(buildVersionedProfile('erased', version)));
      }
      yield* dsl.expectProfileAbsent('erased');
    })
  );

  it.effect('rejects older snapshots of a Profile whose deletion arrived first', () =>
    Effect.gen(function* () {
      const dsl = yield* acquire;
      dsl.expectCompleted(yield* dsl.eraseProfile('unseen', 3));
      dsl.expectIgnored(yield* dsl.publishProfile(buildVersionedProfile('unseen', 2)));
      yield* dsl.expectProfileAbsent('unseen');
    })
  );

  it.effect('sweeps a tombstone 14 days after it was stored, however often it is redelivered', () =>
    Effect.gen(function* () {
      const dsl = yield* acquire;
      yield* dsl.eraseProfile('swept', 3);
      yield* TestClock.adjust('10 days');
      dsl.expectIgnored(yield* dsl.eraseProfile('swept', 3));
      yield* TestClock.adjust('4 days');
      yield* TestClock.adjust(-1);
      yield* dsl.expectSweptTombstones(0);
      dsl.expectIgnored(yield* dsl.publishProfile(buildVersionedProfile('swept', 2)));
      yield* TestClock.adjust(1);
      yield* dsl.expectSweptTombstones(1);
      yield* dsl.expectSweptTombstones(0);
    })
  );

  it.effect('stores a new tombstone when a deletion is replayed after the sweep', () =>
    Effect.gen(function* () {
      const dsl = yield* acquire;
      yield* dsl.eraseProfile('replayed', 3);
      yield* TestClock.adjust('14 days');
      yield* dsl.expectSweptTombstones(1);
      dsl.expectCompleted(yield* dsl.eraseProfile('replayed', 3));
      dsl.expectIgnored(yield* dsl.publishProfile(buildVersionedProfile('replayed', 2)));
      yield* dsl.expectProfileAbsent('replayed');
      yield* dsl.expectSweptTombstones(0);
      yield* TestClock.adjust('14 days');
      yield* dsl.expectSweptTombstones(1);
    })
  );

  it.effect('keeps published Profiles when it sweeps', () =>
    Effect.gen(function* () {
      const dsl = yield* acquire;
      const snapshot = buildVersionedProfile('kept', 1);
      yield* dsl.publishProfile(snapshot);
      yield* TestClock.adjust('365 days');
      yield* dsl.expectSweptTombstones(0);
      yield* dsl.expectProfileVisible('kept', snapshot);
    })
  );
}
