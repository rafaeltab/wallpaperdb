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
  const acquire = gatewayDsl.openSearch.scoped().pipe(
    Effect.map((scoped) => ({
      ...scoped,
      read: (id: string) => scoped.adapter.read.wallpaper(id),
    }))
  );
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
        const { project, retention, read, colorRecords, assetRecords } = yield* acquire;
        const id = 'ended';
        const live = [
          buildWallpaperPublished(id),
          buildAssetCapabilitiesAnnounced(`asset-${id}`, '1'),
          buildAssetColorsMeasured(`asset-${id}`, `source-${id}`),
        ];
        for (const change of live) yield* project.record(change);
        expect(yield* read(id)).not.toBeNull();
        expect(yield* colorRecords()).toBe(1);

        yield* project.record(end(id));
        yield* TestClock.adjust('14 days');
        expect(yield* retention.sweep()).toBe(1);
        for (const change of live) {
          expect(yield* project.record(change)).toEqual({ _tag: 'Ignored' });
        }
        expect(yield* read(id)).toBeNull();
        expect(yield* colorRecords()).toBe(0);
        // No event from before the end can arrive any more: 7 days in the stream, 14 in quarantine
        // and 7 in the stream again.
        yield* TestClock.adjust('335 hours');
        expect(yield* retention.sweep()).toBe(0);
        yield* TestClock.adjust('1 hour');
        expect(yield* retention.sweep()).toBe(1);
        expect(yield* assetRecords()).toBe(0);
      })
    );
  }

  effectIt.effect('counts the age of an ended Asset from when a backfill stored it', () =>
    Effect.gen(function* () {
      const { project, retention, read, assetRecords } = yield* acquire;
      const id = 'long-ended';
      // It ended long ago, but this index only learns about it now.
      yield* TestClock.adjust('365 days');
      yield* project.record(buildAssetCapabilitiesAnnounced(`asset-${id}`, '2', 'terminal'));
      yield* project.record(buildAssetCapabilitiesAnnounced('asset-other', '1'));
      expect(yield* retention.sweep()).toBe(0);
      yield* project.record(buildWallpaperPublished(id));
      expect(yield* read(id)).toBeNull();
      yield* TestClock.adjust('28 days');
      // Only the ended Asset: the late publication stored nothing, and live Assets stay.
      expect(yield* retention.sweep()).toBe(1);
      expect(yield* assetRecords()).toBe(1);
    })
  );

  effectIt.effect(
    'keeps a Wallpaper and its colors out when a stale page follows its deletion',
    () =>
      Effect.gen(function* () {
        const { project, retention, read, colorRecords } = yield* acquire;
        const id = 'stale';
        yield* project.record(buildAssetCapabilitiesAnnounced(`asset-${id}`, '1'));
        yield* project.record(buildAssetColorsMeasured(`asset-${id}`, `source-${id}`));
        expect(yield* colorRecords()).toBe(1);

        yield* project.record(buildWallpaperDeleted(id));
        yield* TestClock.adjust('5 minutes');
        yield* project.record(buildWallpaperPublished(id));
        expect(yield* read(id)).toBeNull();
        expect(yield* colorRecords()).toBe(0);

        yield* TestClock.adjust('14 days');
        expect(yield* retention.sweep()).toBe(1);
        yield* project.record(buildAssetCapabilitiesAnnounced(`asset-${id}`, '2'));
        expect(yield* read(id)).toBeNull();
        expect(yield* colorRecords()).toBe(0);
      })
  );

  effectIt.effect('keeps out colors that arrive only after their Wallpaper was deleted', () =>
    Effect.gen(function* () {
      const { project, retention, read, colorRecords } = yield* acquire;
      const id = 'late-colors';
      const measured = (revision: number) =>
        buildAssetColorsMeasured(`asset-${id}`, `source-${id}`, { revision });
      yield* project.record(buildWallpaperDeleted(id));
      yield* TestClock.adjust('5 minutes');
      expect(yield* project.record(measured(1))).toEqual({ _tag: 'Ignored' });
      yield* TestClock.adjust('14 days');
      expect(yield* retention.sweep()).toBe(1);
      expect(yield* project.record(measured(2))).toEqual({ _tag: 'Ignored' });
      expect(yield* project.record(buildWallpaperPublished(id))).toEqual({ _tag: 'Ignored' });
      expect(yield* read(id)).toBeNull();
      expect(yield* colorRecords()).toBe(0);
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
  const tombstone = (id: string) => ({
    wallpaperId: id,
    deleted: true,
    deletedAt: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T[\d:.]+Z$/),
  });
  const search = (selection: Partial<SearchSelection>) =>
    store.searchWallpapers({ size: 10, sortOrder: 'asc', ...selection });

  it('replaces everything stored about a deleted wallpaper with a tombstone', async () => {
    await publish('deleted', 'deleted-contributor');
    await addColors('deleted');
    const before = Date.now();
    expect(await remove('deleted')).toEqual({ _tag: 'Completed' });
    const document = await store.readWallpaperSource('deleted');
    expect(document).toEqual(tombstone('deleted'));
    // The retention period starts when the Catalogue deletes, not when the event occurred.
    expect(Date.parse(String(document?.deletedAt))).toBeGreaterThanOrEqual(before);

    const indexed = await store.client.search({
      index: store.options.wallpaperIndex,
      body: {
        query: {
          bool: {
            filter: [{ term: { wallpaperId: 'deleted' } }],
            should: [
              { exists: { field: 'userId' } },
              { exists: { field: 'colorReady' } },
              { exists: { field: `utilities.${colorUtilityFields[0]}` } },
              { exists: { field: 'asset.assetId' } },
              { exists: { field: 'asset.deliverable' } },
            ],
            minimum_should_match: 1,
          },
        },
      },
    });
    expect(indexed.body.hits.hits).toEqual([]);
  });

  it('keeps a wallpaper deleted when the deletion races with its other events', async () => {
    const id = 'deleted-race';
    await Promise.all([
      store.record(buildWallpaperPublished(id, { profileId: id })),
      store.record(buildAssetCapabilitiesAnnounced(`asset-${id}`, '1', originalOnlyDelivery)),
      addColors(id),
      remove(id),
    ]);
    expect(await store.readWallpaperSource(id)).toEqual(tombstone(id));
    expect(await store.readWallpaper(id)).toBeNull();
  });

  it('completes a deletion only once no search finds the wallpaper, while it is still being published', async () => {
    const ids = Array.from({ length: 24 }, (_, index) => `deleted-while-published-${index}`);
    await Promise.all(ids.map((id) => publish(id)));
    const found = async (id: string) => (await search({ profileId: id })).total;
    expect(await Promise.all(ids.map(found))).toEqual(ids.map(() => 1));
    const publications = ids.flatMap((id) =>
      [2, 3, 4].flatMap((version) => [
        store.record(buildWallpaperPublished(id, { profileId: id, version })),
        store.record(
          buildAssetCapabilitiesAnnounced(`asset-${id}`, `${version}`, originalOnlyDelivery)
        ),
      ])
    );
    const foundOnCompletion = await Promise.all(
      ids.map(async (id) => {
        await remove(id);
        return found(id);
      })
    );
    expect(foundOnCompletion).toEqual(ids.map(() => 0));
    await Promise.all(publications);
    await store.refreshIndex(store.options.wallpaperIndex);
    expect(await Promise.all(ids.map(found))).toEqual(ids.map(() => 0));
    expect(await Promise.all(ids.map((id) => store.readWallpaperSource(id)))).toEqual(
      ids.map(tombstone)
    );
  });

  it('excludes deleted wallpapers from results, totals, filters and pages', async () => {
    const profileId = 'deletion-reads';
    for (const suffix of ['a', 'b', 'c', 'd']) {
      const id = `${profileId}-${suffix}`;
      await publish(id, profileId);
      await addColors(id);
    }
    const ids = (batch: SearchBatch) => batch.entries.map((entry) => entry.wallpaper.wallpaperId);
    const first = await search({ profileId, size: 1 });
    await remove(`${profileId}-a`);
    await remove(`${profileId}-c`);
    const live = [`${profileId}-b`, `${profileId}-d`];
    for (const selection of [
      {},
      { rendition: { format: 'png' as const } },
      { color: { targetCount: 1, utilities: [{ key: colorUtilityFields[0], multiplicity: 1 }] } },
    ]) {
      const result = await search({ profileId, ...selection });
      expect(ids(result).sort()).toEqual(live);
      expect(result.total).toBe(2);
    }
    // The cursor of a since deleted wallpaper still leads to the next live ones.
    const next = await search({ profileId, size: 1, searchAfter: first.entries[0].cursor });
    expect(ids(next)).toEqual([live[0]]);
    const last = await search({ profileId, size: 1, searchAfter: next.entries[0].cursor });
    expect(ids(last)).toEqual([live[1]]);
  });

  it('hides a document marked as deleted even if it still names its contributor', async () => {
    const id = 'marked-deleted';
    await store.indexDocument(store.options.wallpaperIndex, id, {
      wallpaperId: id,
      userId: id,
      asset: deliverableAssetDocument(id),
      uploadedAt: DEFAULT_TIMESTAMP,
      updatedAt: DEFAULT_TIMESTAMP,
      deleted: true,
      deletedAt: DEFAULT_TIMESTAMP,
    });
    expect(await store.readWallpaper(id)).toBeNull();
    expect(await search({ profileId: id })).toEqual({ entries: [], total: 0 });
  });

  it('deletes a stored wallpaper that this version can no longer read', async () => {
    const id = 'unreadable';
    await store.indexDocument(store.options.wallpaperIndex, id, {
      wallpaperId: id,
      userId: id,
      uploadedAt: DEFAULT_TIMESTAMP,
      updatedAt: DEFAULT_TIMESTAMP,
      colorReady: 'superseded-utility-version',
    });
    expect(
      await Effect.runPromise(
        Effect.flip(store.fixture.project.record(buildWallpaperPublished(id)))
      )
    ).toMatchObject({ _tag: 'ProjectionUnavailable' });
    expect(await remove(id)).toEqual({ _tag: 'Completed' });
    expect(await store.readWallpaperSource(id)).toEqual(tombstone(id));
    expect(await store.readWallpaper(id)).toBeNull();
  });

  it('adds the tombstone fields to an index created before them and keeps its wallpapers', async () => {
    const index = store.search.index('before-tombstones');
    const current = await store.client.indices.getMapping({
      index: store.options.wallpaperIndex,
    });
    const mappings = structuredClone(current.body[store.options.wallpaperIndex].mappings);
    delete mappings.properties.deleted;
    delete mappings.properties.deletedAt;
    await store.client.indices.create({
      index,
      body: { settings: { 'index.mapping.total_fields.limit': 10100 }, mappings },
    });
    await store.indexDocument(index, 'existing', {
      wallpaperId: 'existing',
      userId: 'owner',
      asset: deliverableAssetDocument('existing'),
      uploadedAt: DEFAULT_TIMESTAMP,
      updatedAt: DEFAULT_TIMESTAMP,
    });
    const upgraded = await acquireSearchFixture({ ...store.options, wallpaperIndex: index });
    try {
      const mapping = await store.client.indices.getMapping({ index });
      expect(mapping.body[index].mappings.properties).toMatchObject({
        deleted: { type: 'boolean' },
        deletedAt: { type: 'date' },
      });
      expect(await Effect.runPromise(upgraded.adapter.read.wallpaper('existing'))).toMatchObject({
        wallpaperId: 'existing',
        profileId: 'owner',
      });
    } finally {
      await upgraded.dispose();
    }
  });
});
