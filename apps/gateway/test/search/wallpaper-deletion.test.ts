import { it as effectIt } from '@effect/vitest';
import { Effect } from 'effect';
import { TestClock } from 'effect/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  type ColorDescriptor,
  colorUtilityFields,
  type SearchBatch,
  type SearchSelection,
} from '../../src/capabilities/catalogue/index.js';
import { wallpaperTombstoneContract } from '../dsl/contracts/wallpaper-tombstone-contract.js';
import { deliverableAssetDocument, originalOnlyDelivery } from '../dsl/domain/assets.js';
import { DEFAULT_TIMESTAMP } from '../dsl/domain/catalogue.js';
import { colorFixture } from '../dsl/domain/color-reference.js';
import {
  buildAssetCapabilitiesAnnounced,
  buildAssetColorsMeasured,
  buildWallpaperDeleted,
  buildWallpaperPublished,
} from '../dsl/domain/events.js';
import { gatewayDsl } from '../dsl/index.js';
import { acquireSearchFixture, createSearchFixture } from '../search-fixture.js';
import { drivenAdapterIntegrationTests } from '../tags.js';

const colors = colorFixture.descriptor;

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

  async function publish(id: string, owner = id, time = DEFAULT_TIMESTAMP) {
    await store.record(buildWallpaperPublished(id, { profileId: owner, occurredAt: time }));
    return store.record(buildAssetCapabilitiesAnnounced(`asset-${id}`, '1', originalOnlyDelivery));
  }
  function addColors(id: string, descriptor: ColorDescriptor = colors, time = DEFAULT_TIMESTAMP) {
    return store.record({
      ...buildAssetColorsMeasured(`asset-${id}`, `source-${id}`, { occurredAt: time }),
      descriptor,
    });
  }
  const remove = (id: string) => store.record(buildWallpaperDeleted(id));
  const search = (selection: Partial<SearchSelection>) =>
    store.searchWallpapers({ size: 10, sortOrder: 'asc', ...selection });

  it('replaces everything stored about a deleted wallpaper with a tombstone', async () => {
    const ids = store.aliases();
    const id = ids.wallpaper('deleted');
    await publish(id, ids.profile('contributor'));
    await addColors(id);
    const before = Date.now();
    store.expectCompleted(await remove(id));
    // The retention period starts when the Catalogue deletes, not when the event occurred.
    await store.expectTombstonedWallpaper(id, {
      deletedAfterMs: before,
      checkNoIndexedFields: true,
    });
  });

  it('keeps a wallpaper deleted when the deletion races with its other events', async () => {
    const ids = store.aliases();
    const id = ids.wallpaper('race');
    await Promise.all([
      store.record(buildWallpaperPublished(id, { profileId: id })),
      store.record(buildAssetCapabilitiesAnnounced(`asset-${id}`, '1', originalOnlyDelivery)),
      addColors(id),
      remove(id),
    ]);
    await store.expectTombstonedWallpaper(id);
    await store.expectWallpaperAbsent(id);
  });

  it('completes a deletion only once no search finds the wallpaper, while it is still being published', async () => {
    const ids = store.aliases();
    const wallpapers = Array.from({ length: 24 }, (_, index) => ids.wallpaper(`item-${index}`));
    await Promise.all(wallpapers.map((id) => publish(id)));
    const found = async (id: string) => (await search({ profileId: id })).total;
    expect(await Promise.all(wallpapers.map(found))).toEqual(wallpapers.map(() => 1));
    const publications = wallpapers.flatMap((id) =>
      [2, 3, 4].flatMap((version) => [
        store.record(buildWallpaperPublished(id, { profileId: id, version })),
        store.record(
          buildAssetCapabilitiesAnnounced(`asset-${id}`, `${version}`, originalOnlyDelivery)
        ),
      ])
    );
    const foundOnCompletion = await Promise.all(
      wallpapers.map(async (id) => {
        await remove(id);
        return found(id);
      })
    );
    expect(foundOnCompletion).toEqual(wallpapers.map(() => 0));
    await Promise.all(publications);
    await store.refreshIndex(store.options.wallpaperIndex);
    expect(await Promise.all(wallpapers.map(found))).toEqual(wallpapers.map(() => 0));
    await Promise.all(wallpapers.map((id) => store.expectTombstonedWallpaper(id)));
  });

  it('excludes deleted wallpapers from results, totals, filters and pages', async () => {
    const ids = store.aliases();
    const profileId = ids.profile('owner');
    for (const suffix of ['a', 'b', 'c', 'd']) {
      const id = ids.wallpaper(suffix);
      await publish(id, profileId);
      await addColors(id);
    }
    const wallpaperIds = (batch: SearchBatch) =>
      batch.entries.map((entry) => entry.wallpaper.wallpaperId);
    const first = await search({ profileId, size: 1 });
    await remove(ids.wallpaper('a'));
    await remove(ids.wallpaper('c'));
    const live = [ids.wallpaper('b'), ids.wallpaper('d')];
    for (const selection of [
      {},
      { rendition: { format: 'png' as const } },
      { color: { targetCount: 1, utilities: [{ key: colorUtilityFields[0], multiplicity: 1 }] } },
    ]) {
      const result = await search({ profileId, ...selection });
      expect(wallpaperIds(result).sort()).toEqual(live);
      expect(result.total).toBe(2);
    }
    // The cursor of a since deleted wallpaper still leads to the next live ones.
    const next = await store.expectVisibleWallpapers([live[0]], {
      profileId,
      size: 1,
      searchAfter: first.entries[0].cursor,
    });
    await store.expectVisibleWallpapers([live[1]], {
      profileId,
      size: 1,
      searchAfter: next.entries[0].cursor,
    });
  });

  it('hides a document marked as deleted even if it still names its contributor', async () => {
    const ids = store.aliases();
    const id = ids.wallpaper('marked-deleted');
    await store.indexDocument(store.options.wallpaperIndex, id, {
      wallpaperId: id,
      userId: id,
      asset: deliverableAssetDocument(id),
      uploadedAt: DEFAULT_TIMESTAMP,
      updatedAt: DEFAULT_TIMESTAMP,
      deleted: true,
      deletedAt: DEFAULT_TIMESTAMP,
    });
    await store.expectWallpaperAbsent(id, { profileId: id });
  });

  it('deletes a stored wallpaper that this version can no longer read', async () => {
    const ids = store.aliases();
    const id = ids.wallpaper('unreadable');
    await store.indexDocument(store.options.wallpaperIndex, id, {
      wallpaperId: id,
      userId: id,
      uploadedAt: DEFAULT_TIMESTAMP,
      updatedAt: DEFAULT_TIMESTAMP,
      colorReady: 'superseded-utility-version',
    });
    await store.expectProjectionUnavailable(
      store.fixture.project.record(buildWallpaperPublished(id))
    );
    store.expectCompleted(await remove(id));
    await store.expectTombstonedWallpaper(id);
    await store.expectWallpaperAbsent(id);
  });

  it('adds the tombstone fields to an index created before them and keeps its wallpapers', async () => {
    const ids = store.aliases();
    const index = store.search.index(ids.index('before-tombstones'));
    const existing = ids.wallpaper('existing');
    const owner = ids.profile('owner');
    await store.createWallpaperIndexWithoutFields(index, ['deleted', 'deletedAt']);
    await store.indexDocument(index, existing, {
      wallpaperId: existing,
      userId: owner,
      asset: deliverableAssetDocument(existing),
      uploadedAt: DEFAULT_TIMESTAMP,
      updatedAt: DEFAULT_TIMESTAMP,
    });
    const upgraded = await acquireSearchFixture({ ...store.options, wallpaperIndex: index });
    try {
      const mapping = await store.getIndexMapping(index);
      expect(mapping.properties).toMatchObject({
        deleted: { type: 'boolean' },
        deletedAt: { type: 'date' },
      });
      expect(await Effect.runPromise(upgraded.adapter.read.wallpaper(existing))).toMatchObject({
        wallpaperId: existing,
        profileId: owner,
      });
    } finally {
      await upgraded.dispose();
    }
  });
});
