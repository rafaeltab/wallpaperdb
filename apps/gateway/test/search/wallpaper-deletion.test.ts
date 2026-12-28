import { it as effectIt } from '@effect/vitest';
import { Effect } from 'effect';
import { TestClock } from 'effect/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { colorUtilityFields, type SearchBatch } from '../../src/capabilities/catalogue/index.js';
import { wallpaperTombstoneContract } from '../dsl/contracts/wallpaper-tombstone-contract.js';
import { deliverableAssetDocument, originalOnlyDelivery } from '../dsl/domain/assets.js';
import { DEFAULT_TIMESTAMP } from '../dsl/domain/catalogue.js';
import {
  buildAssetCapabilitiesAnnounced,
  buildAssetColorsMeasured,
  buildWallpaperDeleted,
  buildWallpaperPublished,
} from '../dsl/domain/events.js';
import { gatewayDsl } from '../dsl/index.js';
import type { AliasedOpenSearchDsl } from '../dsl/opensearch-dsl.js';
import { acquireSearchFixture, createSearchFixture } from '../search-fixture.js';
import { drivenAdapterIntegrationTests } from '../tags.js';

describe('OpenSearch wallpaper tombstones', drivenAdapterIntegrationTests, () => {
  beforeAll(() => createSearchFixture().connect(), gatewayDsl.openSearch.setupTimeout);
  const acquire = gatewayDsl.openSearch.scoped();
  wallpaperTombstoneContract(gatewayDsl.catalogue.withOpenSearchScoped());

  for (const [name, end] of [
    [
      'its Asset ended',
      (id: string) => buildAssetCapabilitiesAnnounced(`asset-${id}`, '2', 'terminal'),
    ],
    ['it was deleted', (id: string) => buildWallpaperDeleted(id)],
  ] as const) {
    effectIt.effect(`keeps a Wallpaper and its colors out after the sweep when ${name}`, () =>
      Effect.gen(function* () {
        const scoped = yield* acquire;
        const id = 'ended';
        const live = [
          buildWallpaperPublished(id),
          buildAssetCapabilitiesAnnounced(`asset-${id}`, '1'),
          buildAssetColorsMeasured(`asset-${id}`, `source-${id}`),
        ];
        for (const change of live) yield* scoped.project.record(change);
        yield* scoped.expectWallpaperVisible(id);
        yield* scoped.expectColorRecordCount(1);

        yield* scoped.project.record(end(id));
        yield* TestClock.adjust('14 days');
        yield* scoped.expectSweptTombstones(1);
        for (const change of live) {
          yield* scoped.expectRecordedIgnored(change);
        }
        yield* scoped.expectWallpaperAbsent(id);
        yield* scoped.expectColorRecordCount(0);
        // No event from before the end can arrive any more: 7 days in the stream, 14 in quarantine
        // and 7 in the stream again.
        yield* TestClock.adjust('335 hours');
        yield* scoped.expectSweptTombstones(0);
        yield* TestClock.adjust('1 hour');
        yield* scoped.expectSweptTombstones(1);
        yield* scoped.expectAssetRecordCount(0);
      })
    );
  }

  effectIt.effect('counts the age of an ended Asset from when a backfill stored it', () =>
    Effect.gen(function* () {
      const scoped = yield* acquire;
      const id = 'long-ended';
      // It ended long ago, but this index only learns about it now.
      yield* TestClock.adjust('365 days');
      yield* scoped.project.record(buildAssetCapabilitiesAnnounced(`asset-${id}`, '2', 'terminal'));
      yield* scoped.project.record(buildAssetCapabilitiesAnnounced('asset-other', '1'));
      yield* scoped.expectSweptTombstones(0);
      yield* scoped.project.record(buildWallpaperPublished(id));
      yield* scoped.expectWallpaperAbsent(id);
      yield* TestClock.adjust('28 days');
      // Only the ended Asset: the late publication stored nothing, and live Assets stay.
      yield* scoped.expectSweptTombstones(1);
      yield* scoped.expectAssetRecordCount(1);
    })
  );

  effectIt.effect(
    'keeps a Wallpaper and its colors out when a stale page follows its deletion',
    () =>
      Effect.gen(function* () {
        const scoped = yield* acquire;
        const id = 'stale';
        yield* scoped.project.record(buildAssetCapabilitiesAnnounced(`asset-${id}`, '1'));
        yield* scoped.project.record(buildAssetColorsMeasured(`asset-${id}`, `source-${id}`));
        yield* scoped.expectColorRecordCount(1);

        yield* scoped.project.record(buildWallpaperDeleted(id));
        yield* TestClock.adjust('5 minutes');
        yield* scoped.project.record(buildWallpaperPublished(id));
        yield* scoped.expectWallpaperAbsent(id);
        yield* scoped.expectColorRecordCount(0);

        yield* TestClock.adjust('14 days');
        yield* scoped.expectSweptTombstones(1);
        yield* scoped.project.record(buildAssetCapabilitiesAnnounced(`asset-${id}`, '2'));
        yield* scoped.expectWallpaperAbsent(id);
        yield* scoped.expectColorRecordCount(0);
      })
  );

  effectIt.effect('keeps out colors that arrive only after their Wallpaper was deleted', () =>
    Effect.gen(function* () {
      const scoped = yield* acquire;
      const id = 'late-colors';
      const measured = (revision: number) =>
        buildAssetColorsMeasured(`asset-${id}`, `source-${id}`, { revision });
      yield* scoped.project.record(buildWallpaperDeleted(id));
      yield* TestClock.adjust('5 minutes');
      yield* scoped.expectRecordedIgnored(measured(1));
      yield* TestClock.adjust('14 days');
      yield* scoped.expectSweptTombstones(1);
      yield* scoped.expectRecordedIgnored(measured(2));
      yield* scoped.expectRecordedIgnored(buildWallpaperPublished(id));
      yield* scoped.expectWallpaperAbsent(id);
      yield* scoped.expectColorRecordCount(0);
    })
  );
});

describe('Deleted wallpapers in OpenSearch', drivenAdapterIntegrationTests, () => {
  const store = gatewayDsl.openSearch.live();
  beforeAll(() => store.connect(), gatewayDsl.openSearch.setupTimeout);
  afterAll(() => store.disconnect());

  async function publish(scope: AliasedOpenSearchDsl, id: string, profileId = id) {
    await scope.recordAll([
      buildWallpaperPublished(id, { profileId }),
      buildAssetCapabilitiesAnnounced(`asset-${id}`, '1', originalOnlyDelivery),
    ]);
  }
  const coloring = (id: string) => buildAssetColorsMeasured(`asset-${id}`, `source-${id}`);

  it('replaces everything stored about a deleted wallpaper with a tombstone', async () => {
    const scope = store.scoped();
    const id = 'deleted';
    await publish(scope, id, 'contributor');
    await scope.record(coloring(id));
    const before = Date.now();
    await scope.expectRecordedCompleted(buildWallpaperDeleted(id));
    // The retention period starts when the Catalogue deletes, not when the event occurred.
    await scope.expectTombstonedWallpaper(id, {
      deletedAfterMs: before,
      checkNoIndexedFields: true,
    });
  });

  it('keeps a wallpaper deleted when the deletion races with its other events', async () => {
    const scope = store.scoped();
    const id = 'race';
    await Promise.all([
      scope.record(buildWallpaperPublished(id, { profileId: id })),
      scope.record(buildAssetCapabilitiesAnnounced(`asset-${id}`, '1', originalOnlyDelivery)),
      scope.record(coloring(id)),
      scope.record(buildWallpaperDeleted(id)),
    ]);
    await scope.expectTombstonedWallpaper(id);
    await scope.expectWallpaperAbsent(id);
  });

  it('completes a deletion only once no search finds the wallpaper, while it is still being published', async () => {
    const scope = store.scoped();
    const wallpapers = Array.from({ length: 24 }, (_, index) => `item-${index}`);
    await Promise.all(wallpapers.map((id) => publish(scope, id)));
    const found = async (id: string) => (await scope.searchWallpapers({ profileId: id })).total;
    expect(await Promise.all(wallpapers.map(found))).toEqual(wallpapers.map(() => 1));
    const publications = wallpapers.flatMap((id) =>
      [2, 3, 4].flatMap((version) => [
        scope.record(buildWallpaperPublished(id, { profileId: id, version })),
        scope.record(
          buildAssetCapabilitiesAnnounced(`asset-${id}`, `${version}`, originalOnlyDelivery)
        ),
      ])
    );
    const foundOnCompletion = await Promise.all(
      wallpapers.map(async (id) => {
        await scope.record(buildWallpaperDeleted(id));
        return found(id);
      })
    );
    expect(foundOnCompletion).toEqual(wallpapers.map(() => 0));
    await Promise.all(publications);
    await store.refreshIndex(store.options.wallpaperIndex);
    expect(await Promise.all(wallpapers.map(found))).toEqual(wallpapers.map(() => 0));
    await Promise.all(wallpapers.map((id) => scope.expectTombstonedWallpaper(id)));
  });

  it('excludes deleted wallpapers from results, totals, filters and pages', async () => {
    const scope = store.scoped();
    const profileId = 'owner';
    for (const id of ['a', 'b', 'c', 'd']) {
      await publish(scope, id, profileId);
      await scope.record(coloring(id));
    }
    const wallpaperIds = (batch: SearchBatch) =>
      batch.entries.map((entry) => entry.wallpaper.wallpaperId);
    const first = await scope.searchWallpapers({ profileId, size: 1 });
    await scope.record(buildWallpaperDeleted('a'));
    await scope.record(buildWallpaperDeleted('c'));
    const live = ['b', 'd'];
    for (const selection of [
      {},
      { rendition: { format: 'png' as const } },
      { color: { targetCount: 1, utilities: [{ key: colorUtilityFields[0], multiplicity: 1 }] } },
    ]) {
      const result = await scope.searchWallpapers({ profileId, ...selection });
      expect(wallpaperIds(result).sort()).toEqual(live);
      expect(result.total).toBe(2);
    }
    // The cursor of a since deleted wallpaper still leads to the next live ones.
    const next = await scope.expectVisibleWallpapers([live[0]], {
      profileId,
      size: 1,
      searchAfter: first.entries[0].cursor,
    });
    await scope.expectVisibleWallpapers([live[1]], {
      profileId,
      size: 1,
      searchAfter: next.entries[0].cursor,
    });
  });

  it('hides a document marked as deleted even if it still names its contributor', async () => {
    const scope = store.scoped();
    const id = 'marked-deleted';
    const wallpaperId = scope.aliases.wallpaper(id);
    await scope.indexWallpaperDocument(id, {
      wallpaperId,
      userId: scope.aliases.profile(id),
      asset: deliverableAssetDocument(wallpaperId),
      uploadedAt: DEFAULT_TIMESTAMP,
      updatedAt: DEFAULT_TIMESTAMP,
      deleted: true,
      deletedAt: DEFAULT_TIMESTAMP,
    });
    await scope.expectWallpaperAbsent(id, { profileId: id });
  });

  it('deletes a stored wallpaper that this version can no longer read', async () => {
    const scope = store.scoped();
    const id = 'unreadable';
    await scope.indexWallpaperDocument(id, {
      wallpaperId: scope.aliases.wallpaper(id),
      userId: scope.aliases.profile(id),
      uploadedAt: DEFAULT_TIMESTAMP,
      updatedAt: DEFAULT_TIMESTAMP,
      colorReady: 'superseded-utility-version',
    });
    await scope.expectProjectionUnavailable(scope.project.record(buildWallpaperPublished(id)));
    await scope.expectRecordedCompleted(buildWallpaperDeleted(id));
    await scope.expectTombstonedWallpaper(id);
    await scope.expectWallpaperAbsent(id);
  });

  it('adds the tombstone fields to an index created before them and keeps its wallpapers', async () => {
    const scope = store.scoped();
    const index = scope.index('before-tombstones');
    const existing = scope.aliases.wallpaper('existing');
    await store.createWallpaperIndexWithoutFields(index, ['deleted', 'deletedAt']);
    await scope.indexWallpaperDocument(
      'existing',
      {
        wallpaperId: existing,
        userId: scope.aliases.profile('owner'),
        asset: deliverableAssetDocument(existing),
        uploadedAt: DEFAULT_TIMESTAMP,
        updatedAt: DEFAULT_TIMESTAMP,
      },
      { index }
    );
    const upgraded = await acquireSearchFixture({ ...store.options, wallpaperIndex: index });
    try {
      const mapping = await store.getIndexMapping(index);
      expect(mapping.properties).toMatchObject({
        deleted: { type: 'boolean' },
        deletedAt: { type: 'date' },
      });
      expect(
        await Effect.runPromise(scope.through(upgraded).read.wallpaper('existing'))
      ).toMatchObject({
        wallpaperId: 'existing',
        profileId: 'owner',
      });
    } finally {
      await upgraded.dispose();
    }
  });
});
