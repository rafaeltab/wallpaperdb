import { it as effectIt } from '@effect/vitest';
import { Client } from '@opensearch-project/opensearch';
import { Effect } from 'effect';
import { TestClock } from 'effect/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { OpenSearchGateway } from '../../src/adapters/opensearch/index.js';
import {
  type ColorDescriptor,
  colorUtilityFields,
  type SearchBatch,
  type SearchSelection,
  type Wallpaper,
} from '../../src/capabilities/catalogue/index.js';
import type {
  ProjectCatalogue,
  ProjectionChange,
} from '../../src/capabilities/projection/index.js';
import {
  announced,
  deleted,
  deliverableAssetDocument,
  originalOnly,
  published,
} from '../helpers/capabilities.js';
import { colorFixture, measuredAsset } from '../helpers/colors.js';
import { drivenAdapterIntegrationTests } from '../helpers/tags.js';
import { wallpaperTombstoneContract } from '../helpers/wallpaper-tombstone-contract.js';
import {
  acquireSearchFixture,
  createSearchFixture,
  searchSetupTimeout,
} from '../search-fixture.js';

const timestamp = '2026-01-01T00:00:00.000Z';
const colors = colorFixture.descriptor;

describe('OpenSearch wallpaper tombstones', drivenAdapterIntegrationTests, () => {
  beforeAll(() => createSearchFixture().connect(), searchSetupTimeout);
  const acquire = Effect.gen(function* () {
    const indices = yield* Effect.acquireRelease(
      Effect.promise(async () => {
        const fixture = createSearchFixture();
        await fixture.connect();
        return fixture;
      }),
      (fixture) => Effect.promise(() => fixture.destroy())
    );
    const catalogue = yield* Effect.acquireRelease(
      Effect.promise(() => acquireSearchFixture(indices.options)),
      (fixture) => Effect.promise(() => fixture.dispose())
    );
    const client = yield* Effect.acquireRelease(
      Effect.sync(() => new Client({ node: indices.options.url })),
      (client) => Effect.promise(() => client.close())
    );
    const count = (index: string) =>
      Effect.promise(async () => {
        await client.indices.refresh({ index });
        return (await client.count({ index })).body.count;
      });
    return {
      ...catalogue,
      read: (id: string) => catalogue.adapter.read.wallpaper(id),
      colorRecords: () => count(indices.options.assetColorsIndex),
      assetRecords: () => count(indices.options.assetCapabilitiesIndex),
    };
  });
  wallpaperTombstoneContract(acquire);

  for (const [name, end] of [
    ['its Asset ended', (id: string) => announced(`asset-${id}`, '2', 'terminal')],
    ['it was deleted', deleted],
  ] as const)
    effectIt.effect(`keeps a Wallpaper and its colors out after the sweep when ${name}`, () =>
      Effect.gen(function* () {
        const { project, retention, read, colorRecords, assetRecords } = yield* acquire;
        const id = 'ended';
        const live = [
          published(id),
          announced(`asset-${id}`, '1'),
          measuredAsset(`asset-${id}`, `source-${id}`),
        ];
        for (const change of live) yield* project.record(change);
        expect(yield* read(id)).not.toBeNull();
        expect(yield* colorRecords()).toBe(1);
        yield* project.record(end(id));
        yield* TestClock.adjust('14 days');
        expect(yield* retention.sweep()).toBe(1);
        for (const change of live)
          expect(yield* project.record(change)).toEqual({ _tag: 'Ignored' });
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

  effectIt.effect('counts the age of an ended Asset from when a backfill stored it', () =>
    Effect.gen(function* () {
      const { project, retention, read, assetRecords } = yield* acquire;
      const id = 'long-ended';
      // It ended long ago, but this index only learns about it now.
      yield* TestClock.adjust('365 days');
      yield* project.record(announced(`asset-${id}`, '2', 'terminal'));
      yield* project.record(announced('asset-other', '1'));
      expect(yield* retention.sweep()).toBe(0);
      yield* project.record(published(id));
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
        yield* project.record(announced(`asset-${id}`, '1'));
        yield* project.record(measuredAsset(`asset-${id}`, `source-${id}`));
        expect(yield* colorRecords()).toBe(1);
        yield* project.record(deleted(id));
        yield* TestClock.adjust('5 minutes');
        yield* project.record(published(id));
        expect(yield* read(id)).toBeNull();
        expect(yield* colorRecords()).toBe(0);
        yield* TestClock.adjust('14 days');
        expect(yield* retention.sweep()).toBe(1);
        yield* project.record(announced(`asset-${id}`, '2'));
        expect(yield* read(id)).toBeNull();
        expect(yield* colorRecords()).toBe(0);
      })
  );

  effectIt.effect('keeps out colors that arrive only after their Wallpaper was deleted', () =>
    Effect.gen(function* () {
      const { project, retention, read, colorRecords } = yield* acquire;
      const id = 'late-colors';
      const colors = (revision: number) =>
        measuredAsset(`asset-${id}`, `source-${id}`, timestamp, 'red', revision);
      yield* project.record(deleted(id));
      yield* TestClock.adjust('5 minutes');
      expect(yield* project.record(colors(1))).toEqual({ _tag: 'Ignored' });
      yield* TestClock.adjust('14 days');
      expect(yield* retention.sweep()).toBe(1);
      expect(yield* project.record(colors(2))).toEqual({ _tag: 'Ignored' });
      expect(yield* project.record(published(id))).toEqual({ _tag: 'Ignored' });
      expect(yield* read(id)).toBeNull();
      expect(yield* colorRecords()).toBe(0);
    })
  );
});

describe('Deleted wallpapers in OpenSearch', drivenAdapterIntegrationTests, () => {
  const searchFixture = createSearchFixture();
  let adapter: OpenSearchGateway;
  let project: ProjectCatalogue;
  let client: Client;
  let fixture: Awaited<ReturnType<typeof acquireSearchFixture>>;
  beforeAll(async () => {
    await searchFixture.connect();
    fixture = await acquireSearchFixture(searchFixture.options);
    adapter = fixture.adapter;
    project = fixture.project;
    client = new Client({ node: searchFixture.options.url });
  }, searchSetupTimeout);
  afterAll(async () => {
    await client?.close();
    await fixture?.dispose();
    await searchFixture.destroy();
  });

  async function record(change: ProjectionChange) {
    return Effect.runPromise(project.record(change));
  }
  async function publish(id: string, owner = id, time = timestamp) {
    await record({ ...published(id, time), profileId: owner });
    return record(announced(`asset-${id}`, '1', originalOnly));
  }
  async function addColors(id: string, descriptor: ColorDescriptor = colors, time = timestamp) {
    return record({ ...measuredAsset(`asset-${id}`, `source-${id}`, time), descriptor });
  }
  async function remove(id: string) {
    return record(deleted(id));
  }
  async function stored(id: string) {
    const result = await client.get({ index: searchFixture.options.wallpaperIndex, id });
    return result.body._source;
  }
  const tombstone = (id: string) => ({
    wallpaperId: id,
    deleted: true,
    deletedAt: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T[\d:.]+Z$/),
  });
  async function get(id: string): Promise<Wallpaper | null> {
    return Effect.runPromise(adapter.read.wallpaper(id));
  }
  async function search(selection: Partial<SearchSelection>): Promise<SearchBatch> {
    return Effect.runPromise(adapter.read.search({ size: 10, sortOrder: 'asc', ...selection }));
  }

  it('replaces everything stored about a deleted wallpaper with a tombstone', async () => {
    await publish('deleted', 'deleted-contributor');
    await addColors('deleted');
    const before = Date.now();
    expect(await remove('deleted')).toEqual({ _tag: 'Completed' });
    const document = await stored('deleted');
    expect(document).toEqual(tombstone('deleted'));
    // The retention period starts when the Catalogue deletes, not when the event occurred.
    expect(Date.parse(document.deletedAt)).toBeGreaterThanOrEqual(before);
    const indexed = await client.search({
      index: searchFixture.options.wallpaperIndex,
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
      record({ ...published(id), profileId: id }),
      record(announced(`asset-${id}`, '1', originalOnly)),
      addColors(id),
      remove(id),
    ]);
    expect(await stored(id)).toEqual(tombstone(id));
    expect(await get(id)).toBeNull();
  });

  it('completes a deletion only once no search finds the wallpaper, while it is still being published', async () => {
    const ids = Array.from({ length: 24 }, (_, index) => `deleted-while-published-${index}`);
    await Promise.all(ids.map((id) => publish(id)));
    const found = async (id: string) => (await search({ profileId: id })).total;
    expect(await Promise.all(ids.map(found))).toEqual(ids.map(() => 1));
    const publications = ids.flatMap((id) =>
      [2, 3, 4].flatMap((version) => [
        record({ ...published(id, timestamp, version), profileId: id }),
        record(announced(`asset-${id}`, `${version}`, originalOnly)),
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
    await client.indices.refresh({ index: searchFixture.options.wallpaperIndex });
    expect(await Promise.all(ids.map(found))).toEqual(ids.map(() => 0));
    expect(await Promise.all(ids.map(stored))).toEqual(ids.map(tombstone));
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
    await client.index({
      index: searchFixture.options.wallpaperIndex,
      id,
      body: {
        wallpaperId: id,
        userId: id,
        asset: deliverableAssetDocument(id),
        uploadedAt: timestamp,
        updatedAt: timestamp,
        deleted: true,
        deletedAt: timestamp,
      },
      refresh: true,
    });
    expect(await get(id)).toBeNull();
    expect(await search({ profileId: id })).toEqual({ entries: [], total: 0 });
  });

  it('deletes a stored wallpaper that this version can no longer read', async () => {
    const id = 'unreadable';
    await client.index({
      index: searchFixture.options.wallpaperIndex,
      id,
      body: {
        wallpaperId: id,
        userId: id,
        uploadedAt: timestamp,
        updatedAt: timestamp,
        colorReady: 'superseded-utility-version',
      },
      refresh: true,
    });
    expect(await Effect.runPromise(Effect.flip(project.record(published(id))))).toMatchObject({
      _tag: 'ProjectionUnavailable',
    });
    expect(await remove(id)).toEqual({ _tag: 'Completed' });
    expect(await stored(id)).toEqual(tombstone(id));
    expect(await get(id)).toBeNull();
  });

  it('adds the tombstone fields to an index created before them and keeps its wallpapers', async () => {
    const index = searchFixture.index('before-tombstones');
    const current = await client.indices.getMapping({
      index: searchFixture.options.wallpaperIndex,
    });
    const mappings = structuredClone(current.body[searchFixture.options.wallpaperIndex].mappings);
    delete mappings.properties.deleted;
    delete mappings.properties.deletedAt;
    await client.indices.create({
      index,
      body: { settings: { 'index.mapping.total_fields.limit': 10100 }, mappings },
    });
    await client.index({
      index,
      id: 'existing',
      body: {
        wallpaperId: 'existing',
        userId: 'owner',
        asset: deliverableAssetDocument('existing'),
        uploadedAt: timestamp,
        updatedAt: timestamp,
      },
      refresh: true,
    });
    const upgraded = await acquireSearchFixture({
      ...searchFixture.options,
      wallpaperIndex: index,
    });
    try {
      const mapping = await client.indices.getMapping({ index });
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
