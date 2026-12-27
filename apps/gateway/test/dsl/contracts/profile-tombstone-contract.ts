import { it } from '@effect/vitest';
import { Effect, type Scope } from 'effect';
import { TestClock } from 'effect/testing';
import { expect } from 'vitest';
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
      expect(yield* dsl.eraseProfile('erased', 3)).toEqual({ _tag: 'Completed' });
      expect(yield* dsl.getProfile('erased')).toBeNull();
      for (const version of [1, 2, 3]) {
        expect(yield* dsl.publishProfile(buildVersionedProfile('erased', version))).toEqual({
          _tag: 'Ignored',
        });
      }
      expect(yield* dsl.getProfile('erased')).toBeNull();
    })
  );

  it.effect('rejects older snapshots of a Profile whose deletion arrived first', () =>
    Effect.gen(function* () {
      const dsl = yield* acquire;
      expect(yield* dsl.eraseProfile('unseen', 3)).toEqual({ _tag: 'Completed' });
      expect(yield* dsl.publishProfile(buildVersionedProfile('unseen', 2))).toEqual({
        _tag: 'Ignored',
      });
      expect(yield* dsl.getProfile('unseen')).toBeNull();
    })
  );

  it.effect('sweeps a tombstone 14 days after it was stored, however often it is redelivered', () =>
    Effect.gen(function* () {
      const dsl = yield* acquire;
      yield* dsl.eraseProfile('swept', 3);
      yield* TestClock.adjust('10 days');
      expect(yield* dsl.eraseProfile('swept', 3)).toEqual({ _tag: 'Ignored' });
      yield* TestClock.adjust('4 days');
      yield* TestClock.adjust(-1);
      expect(yield* dsl.sweepTombstones()).toBe(0);
      expect(yield* dsl.publishProfile(buildVersionedProfile('swept', 2))).toEqual({
        _tag: 'Ignored',
      });
      yield* TestClock.adjust(1);
      expect(yield* dsl.sweepTombstones()).toBe(1);
      expect(yield* dsl.sweepTombstones()).toBe(0);
    })
  );

  it.effect('stores a new tombstone when a deletion is replayed after the sweep', () =>
    Effect.gen(function* () {
      const dsl = yield* acquire;
      yield* dsl.eraseProfile('replayed', 3);
      yield* TestClock.adjust('14 days');
      expect(yield* dsl.sweepTombstones()).toBe(1);
      expect(yield* dsl.eraseProfile('replayed', 3)).toEqual({ _tag: 'Completed' });
      expect(yield* dsl.publishProfile(buildVersionedProfile('replayed', 2))).toEqual({
        _tag: 'Ignored',
      });
      expect(yield* dsl.getProfile('replayed')).toBeNull();
      expect(yield* dsl.sweepTombstones()).toBe(0);
      yield* TestClock.adjust('14 days');
      expect(yield* dsl.sweepTombstones()).toBe(1);
    })
  );

  it.effect('keeps published Profiles when it sweeps', () =>
    Effect.gen(function* () {
      const dsl = yield* acquire;
      const snapshot = buildVersionedProfile('kept', 1);
      yield* dsl.publishProfile(snapshot);
      yield* TestClock.adjust('365 days');
      expect(yield* dsl.sweepTombstones()).toBe(0);
      expect(yield* dsl.getProfile('kept')).toEqual(snapshot);
    })
  );
}
