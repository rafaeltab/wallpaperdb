import { it } from '@effect/vitest';
import { Effect, type Scope } from 'effect';
import { TestClock } from 'effect/testing';
import { expect } from 'vitest';
import type { Wallpaper } from '../../src/capabilities/catalogue/index.js';
import type {
  ProjectCatalogue,
  ProjectionChange,
} from '../../src/capabilities/projection/index.js';
import type { TombstoneRetention } from '../../src/capabilities/tombstones/index.js';
import { announced, originalOnly, published } from './capabilities.js';
import { measuredAsset } from './colors.js';

const timestamp = '2026-01-01T00:00:00.000Z';
const later = '2099-01-01T00:00:00.000Z';
const occurrence = (id: string, occurredAt = timestamp) => ({
  source: 'wallpaperdb/test',
  id,
  occurredAt,
});

function colors(wallpaperId: string, occurredAt: string): ProjectionChange {
  return measuredAsset(`asset-${wallpaperId}`, `source-${wallpaperId}`, occurredAt);
}
function live(wallpaperId: string): ProjectionChange[] {
  return [
    published(wallpaperId, timestamp),
    announced(`asset-${wallpaperId}`, '1', originalOnly),
    colors(wallpaperId, timestamp),
  ];
}
function deleted(wallpaperId: string): ProjectionChange {
  return {
    _tag: 'WallpaperDeleted',
    wallpaperId,
    occurrence: occurrence(`deletion-${wallpaperId}`),
  };
}
/** An event from each owner, dated after the deletion where the owner's events are ordered. */
function staleEvents(wallpaperId: string): ProjectionChange[] {
  return [published(wallpaperId, later), colors(wallpaperId, later)];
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
      expect(yield* project.record(deleted('deleted'))).toEqual({ _tag: 'Completed' });
      expect(yield* read('deleted')).toBeNull();
      for (const event of staleEvents('deleted'))
        expect(yield* project.record(event)).toEqual({ _tag: 'Ignored' });
      yield* project.record(announced('asset-deleted', '2', originalOnly));
      expect(yield* read('deleted')).toBeNull();
    })
  );

  it.effect('ignores every event of a wallpaper whose deletion arrived first', () =>
    Effect.gen(function* () {
      const { project, read } = yield* acquire;
      expect(yield* project.record(deleted('unseen'))).toEqual({ _tag: 'Completed' });
      yield* project.record(published('unseen', later));
      yield* project.record(announced('asset-unseen', '1', originalOnly));
      yield* project.record(colors('unseen', later));
      expect(yield* read('unseen')).toBeNull();
    })
  );

  it.effect('sweeps a tombstone 14 days after it was stored, however often it is redelivered', () =>
    Effect.gen(function* () {
      const { project, retention, read } = yield* acquire;
      for (const event of live('kept')) yield* project.record(event);
      yield* project.record(deleted('swept'));
      yield* TestClock.adjust('10 days');
      expect(yield* project.record(deleted('swept'))).toEqual({ _tag: 'Ignored' });
      yield* TestClock.adjust('4 days');
      yield* TestClock.adjust(-1);
      expect(yield* retention.sweep()).toBe(0);
      yield* project.record(published('swept', later));
      yield* project.record(announced('asset-swept', '1', originalOnly));
      expect(yield* read('swept')).toBeNull();
      yield* TestClock.adjust(1);
      expect(yield* retention.sweep()).toBe(1);
      expect(yield* retention.sweep()).toBe(0);
      expect(yield* read('kept')).not.toBeNull();
    })
  );
}
