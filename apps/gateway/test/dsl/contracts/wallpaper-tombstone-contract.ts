import { it } from '@effect/vitest';
import { Effect, type Scope } from 'effect';
import { TestClock } from 'effect/testing';
import { expect } from 'vitest';
import type { ScopedCatalogueDsl } from '../catalogue-dsl.js';
import { originalOnlyDelivery } from '../domain/assets.js';
import { DEFAULT_TIMESTAMP } from '../domain/catalogue.js';

const later = '2099-01-01T00:00:00.000Z';

function publishLiveWallpaper(dsl: ScopedCatalogueDsl, wallpaperId: string) {
  return Effect.gen(function* () {
    yield* dsl.publishWallpaper(wallpaperId, { occurredAt: DEFAULT_TIMESTAMP });
    yield* dsl.announceCapabilities(`asset-${wallpaperId}`, '1', originalOnlyDelivery);
    yield* dsl.measureColors(`asset-${wallpaperId}`, `source-${wallpaperId}`, {
      occurredAt: DEFAULT_TIMESTAMP,
    });
  });
}

/** Cases every store of wallpapers and their tombstones must satisfy. Each case gets an empty store. */
export function wallpaperTombstoneContract(
  acquire: Effect.Effect<ScopedCatalogueDsl, never, Scope.Scope>
) {
  it.effect('does not restore a deleted wallpaper from any later event', () =>
    Effect.gen(function* () {
      const dsl = yield* acquire;
      yield* publishLiveWallpaper(dsl, 'deleted');
      expect(yield* dsl.getWallpaper('deleted')).not.toBeNull();
      expect(yield* dsl.deleteWallpaper('deleted')).toEqual({ _tag: 'Completed' });
      expect(yield* dsl.getWallpaper('deleted')).toBeNull();
      expect(yield* dsl.publishWallpaper('deleted', { occurredAt: later })).toEqual({
        _tag: 'Ignored',
      });
      expect(
        yield* dsl.measureColors('asset-deleted', 'source-deleted', { occurredAt: later })
      ).toEqual({ _tag: 'Ignored' });
      yield* dsl.announceCapabilities('asset-deleted', '2', originalOnlyDelivery);
      expect(yield* dsl.getWallpaper('deleted')).toBeNull();
    })
  );

  it.effect('ignores every event of a wallpaper whose deletion arrived first', () =>
    Effect.gen(function* () {
      const dsl = yield* acquire;
      expect(yield* dsl.deleteWallpaper('unseen')).toEqual({ _tag: 'Completed' });
      expect(yield* dsl.publishWallpaper('unseen', { occurredAt: later })).toEqual({
        _tag: 'Ignored',
      });
      expect(
        yield* dsl.measureColors('asset-unseen', 'source-unseen', { occurredAt: later })
      ).toEqual({ _tag: 'Ignored' });
      expect(yield* dsl.getWallpaper('unseen')).toBeNull();
    })
  );

  it.effect('sweeps a tombstone 14 days after it was stored, however often it is redelivered', () =>
    Effect.gen(function* () {
      const dsl = yield* acquire;
      yield* publishLiveWallpaper(dsl, 'kept');
      yield* dsl.deleteWallpaper('swept');
      yield* TestClock.adjust('10 days');
      expect(yield* dsl.deleteWallpaper('swept')).toEqual({ _tag: 'Ignored' });
      yield* TestClock.adjust('4 days');
      yield* TestClock.adjust(-1);
      expect(yield* dsl.sweepTombstones()).toBe(0);
      expect(yield* dsl.publishWallpaper('swept', { occurredAt: later })).toEqual({
        _tag: 'Ignored',
      });
      yield* TestClock.adjust(1);
      expect(yield* dsl.sweepTombstones()).toBe(1);
      expect(yield* dsl.sweepTombstones()).toBe(0);
      expect(yield* dsl.getWallpaper('kept')).not.toBeNull();
    })
  );

  it.effect(
    'tombstones live wallpapers on terminal capability announcements and preserves ended-asset retention',
    () =>
      Effect.gen(function* () {
        const dsl = yield* acquire;
        yield* dsl.publishWallpaper('term', { assetId: 'asset-term' });
        yield* dsl.announceCapabilities('asset-term', '1');
        expect(yield* dsl.getWallpaper('term')).not.toBeNull();

        expect(yield* dsl.announceCapabilities('asset-term', '2', 'terminal')).toEqual({
          _tag: 'Completed',
        });
        expect(yield* dsl.getWallpaper('term')).toBeNull();

        yield* TestClock.adjust('14 days');
        expect(yield* dsl.sweepTombstones()).toBe(1);
        expect(yield* dsl.deleteWallpaper('term', { assetId: 'asset-term' })).toEqual({
          _tag: 'Completed',
        });
        yield* TestClock.adjust('14 days');
        expect(yield* dsl.sweepTombstones()).toBe(2);
      })
  );

  it.effect('ignores duplicate and older Wallpaper publication versions', () =>
    Effect.gen(function* () {
      const dsl = yield* acquire;
      expect(yield* dsl.publishWallpaper('ver', { version: 2 })).toEqual({ _tag: 'Completed' });
      expect(yield* dsl.publishWallpaper('ver', { version: 2 })).toEqual({ _tag: 'Ignored' });
      expect(yield* dsl.publishWallpaper('ver', { version: 1 })).toEqual({ _tag: 'Ignored' });
    })
  );

  it.effect('ignores duplicate and older Asset capability revisions', () =>
    Effect.gen(function* () {
      const dsl = yield* acquire;
      expect(yield* dsl.announceCapabilities('asset-ver', '2')).toEqual({ _tag: 'Completed' });
      expect(yield* dsl.announceCapabilities('asset-ver', '2')).toEqual({ _tag: 'Ignored' });
      expect(yield* dsl.announceCapabilities('asset-ver', '1')).toEqual({ _tag: 'Ignored' });
    })
  );

  it.effect('ignores duplicate color revisions and applies newer revisions', () =>
    Effect.gen(function* () {
      const dsl = yield* acquire;
      expect(yield* dsl.measureColors('asset-col', 'source-col', { revision: 1 })).toEqual({
        _tag: 'Completed',
      });
      expect(yield* dsl.measureColors('asset-col', 'source-col', { revision: 1 })).toEqual({
        _tag: 'Ignored',
      });
      expect(yield* dsl.measureColors('asset-col', 'source-col', { revision: 2 })).toEqual({
        _tag: 'Completed',
      });
    })
  );
}
