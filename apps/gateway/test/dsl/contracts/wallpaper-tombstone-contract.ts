import { it } from '@effect/vitest';
import { Effect, type Scope } from 'effect';
import { TestClock } from 'effect/testing';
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
      yield* dsl.expectWallpaperVisible('deleted');
      dsl.expectCompleted(yield* dsl.deleteWallpaper('deleted'));
      yield* dsl.expectWallpaperAbsent('deleted');
      dsl.expectIgnored(yield* dsl.publishWallpaper('deleted', { occurredAt: later }));
      dsl.expectIgnored(
        yield* dsl.measureColors('asset-deleted', 'source-deleted', { occurredAt: later })
      );
      yield* dsl.announceCapabilities('asset-deleted', '2', originalOnlyDelivery);
      yield* dsl.expectWallpaperAbsent('deleted');
    })
  );

  it.effect('ignores every event of a wallpaper whose deletion arrived first', () =>
    Effect.gen(function* () {
      const dsl = yield* acquire;
      dsl.expectCompleted(yield* dsl.deleteWallpaper('unseen'));
      dsl.expectIgnored(yield* dsl.publishWallpaper('unseen', { occurredAt: later }));
      dsl.expectIgnored(
        yield* dsl.measureColors('asset-unseen', 'source-unseen', { occurredAt: later })
      );
      yield* dsl.expectWallpaperAbsent('unseen');
    })
  );

  it.effect('sweeps a tombstone 14 days after it was stored, however often it is redelivered', () =>
    Effect.gen(function* () {
      const dsl = yield* acquire;
      yield* publishLiveWallpaper(dsl, 'kept');
      yield* dsl.deleteWallpaper('swept');
      yield* TestClock.adjust('10 days');
      dsl.expectIgnored(yield* dsl.deleteWallpaper('swept'));
      yield* TestClock.adjust('4 days');
      yield* TestClock.adjust(-1);
      yield* dsl.expectSweptTombstones(0);
      dsl.expectIgnored(yield* dsl.publishWallpaper('swept', { occurredAt: later }));
      yield* TestClock.adjust(1);
      yield* dsl.expectSweptTombstones(1);
      yield* dsl.expectSweptTombstones(0);
      yield* dsl.expectWallpaperVisible('kept');
    })
  );

  it.effect(
    'tombstones live wallpapers on terminal capability announcements and preserves ended-asset retention',
    () =>
      Effect.gen(function* () {
        const dsl = yield* acquire;
        yield* dsl.publishWallpaper('term', { assetId: 'asset-term' });
        yield* dsl.announceCapabilities('asset-term', '1');
        yield* dsl.expectWallpaperVisible('term');

        dsl.expectCompleted(yield* dsl.announceCapabilities('asset-term', '2', 'terminal'));
        yield* dsl.expectWallpaperAbsent('term');

        yield* TestClock.adjust('14 days');
        yield* dsl.expectSweptTombstones(1);
        dsl.expectCompleted(yield* dsl.deleteWallpaper('term', { assetId: 'asset-term' }));
        yield* TestClock.adjust('14 days');
        yield* dsl.expectSweptTombstones(2);
      })
  );

  it.effect('ignores duplicate and older Wallpaper publication versions', () =>
    Effect.gen(function* () {
      const dsl = yield* acquire;
      dsl.expectCompleted(yield* dsl.publishWallpaper('ver', { version: 2 }));
      dsl.expectIgnored(yield* dsl.publishWallpaper('ver', { version: 2 }));
      dsl.expectIgnored(yield* dsl.publishWallpaper('ver', { version: 1 }));
    })
  );

  it.effect('ignores duplicate and older Asset capability revisions', () =>
    Effect.gen(function* () {
      const dsl = yield* acquire;
      dsl.expectCompleted(yield* dsl.announceCapabilities('asset-ver', '2'));
      dsl.expectIgnored(yield* dsl.announceCapabilities('asset-ver', '2'));
      dsl.expectIgnored(yield* dsl.announceCapabilities('asset-ver', '1'));
    })
  );

  it.effect('ignores duplicate color revisions and applies newer revisions', () =>
    Effect.gen(function* () {
      const dsl = yield* acquire;
      dsl.expectCompleted(yield* dsl.measureColors('asset-col', 'source-col', { revision: 1 }));
      dsl.expectIgnored(yield* dsl.measureColors('asset-col', 'source-col', { revision: 1 }));
      dsl.expectCompleted(yield* dsl.measureColors('asset-col', 'source-col', { revision: 2 }));
    })
  );
}
