import { it } from '@effect/vitest';
import { Effect, type Scope } from 'effect';
import { TestClock } from 'effect/testing';
import { expect } from 'vitest';
import type { Wallpaper } from '../../../src/capabilities/catalogue/index.js';
import type {
  ProjectCatalogue,
  ProjectionChange,
} from '../../../src/capabilities/projection/index.js';
import type { TombstoneRetention } from '../../../src/capabilities/tombstones/index.js';
import { originalOnlyDelivery } from '../domain/assets.js';
import { DEFAULT_TIMESTAMP } from '../domain/catalogue.js';
import {
  buildAssetCapabilitiesAnnounced,
  buildAssetColorsMeasured,
  buildWallpaperDeleted,
  buildWallpaperPublished,
} from '../domain/events.js';

const later = '2099-01-01T00:00:00.000Z';

function live(wallpaperId: string): ProjectionChange[] {
  return [
    buildWallpaperPublished(wallpaperId, { occurredAt: DEFAULT_TIMESTAMP }),
    buildAssetCapabilitiesAnnounced(`asset-${wallpaperId}`, '1', originalOnlyDelivery),
    buildAssetColorsMeasured(`asset-${wallpaperId}`, `source-${wallpaperId}`, {
      occurredAt: DEFAULT_TIMESTAMP,
    }),
  ];
}

/** An event from each owner, dated after the deletion where the owner's events are ordered. */
function staleEvents(wallpaperId: string): ProjectionChange[] {
  return [
    buildWallpaperPublished(wallpaperId, { occurredAt: later }),
    buildAssetColorsMeasured(`asset-${wallpaperId}`, `source-${wallpaperId}`, {
      occurredAt: later,
    }),
  ];
}

export interface WallpaperCatalogue {
  readonly project: ProjectCatalogue;
  readonly retention: TombstoneRetention;
  readonly read: (id: string) => Effect.Effect<Wallpaper | null, unknown>;
}

/** Cases every store of wallpapers and their tombstones must satisfy. Each case gets an empty store. */
export function wallpaperTombstoneContract(
  acquire: Effect.Effect<WallpaperCatalogue, never, Scope.Scope>
) {
  it.effect('does not restore a deleted wallpaper from any later event', () =>
    Effect.gen(function* () {
      const { project, read } = yield* acquire;
      for (const event of live('deleted')) yield* project.record(event);
      expect(yield* read('deleted')).not.toBeNull();
      expect(yield* project.record(buildWallpaperDeleted('deleted'))).toEqual({
        _tag: 'Completed',
      });
      expect(yield* read('deleted')).toBeNull();
      for (const event of staleEvents('deleted'))
        expect(yield* project.record(event)).toEqual({ _tag: 'Ignored' });
      yield* project.record(
        buildAssetCapabilitiesAnnounced('asset-deleted', '2', originalOnlyDelivery)
      );
      expect(yield* read('deleted')).toBeNull();
    })
  );

  it.effect('ignores every event of a wallpaper whose deletion arrived first', () =>
    Effect.gen(function* () {
      const { project, read } = yield* acquire;
      expect(yield* project.record(buildWallpaperDeleted('unseen'))).toEqual({
        _tag: 'Completed',
      });
      for (const event of staleEvents('unseen'))
        expect(yield* project.record(event)).toEqual({ _tag: 'Ignored' });
      expect(yield* read('unseen')).toBeNull();
    })
  );

  it.effect('sweeps a tombstone 14 days after it was stored, however often it is redelivered', () =>
    Effect.gen(function* () {
      const { project, retention, read } = yield* acquire;
      for (const event of live('kept')) yield* project.record(event);
      yield* project.record(buildWallpaperDeleted('swept'));
      yield* TestClock.adjust('10 days');
      expect(yield* project.record(buildWallpaperDeleted('swept'))).toEqual({ _tag: 'Ignored' });
      yield* TestClock.adjust('4 days');
      yield* TestClock.adjust(-1);
      expect(yield* retention.sweep()).toBe(0);
      expect(
        yield* project.record(buildWallpaperPublished('swept', { occurredAt: later }))
      ).toEqual({ _tag: 'Ignored' });
      yield* TestClock.adjust(1);
      expect(yield* retention.sweep()).toBe(1);
      expect(yield* retention.sweep()).toBe(0);
      expect(yield* read('kept')).not.toBeNull();
    })
  );
}
