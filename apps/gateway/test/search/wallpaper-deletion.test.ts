import { it as effectIt } from '@effect/vitest';
import { Client } from '@opensearch-project/opensearch';
import { DateTime, Effect } from 'effect';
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
  deliverableAssetDocument,
  originalOnly,
  published,
} from '../helpers/capabilities.js';
import { colorFixture, measuredAsset } from '../helpers/colors.js';
import { drivenAdapterIntegrationTests } from '../helpers/tags.js';
import {
  acquireSearchFixture,
  createSearchFixture,
  searchSetupTimeout,
} from '../search-fixture.js';

const timestamp = '2026-01-01T00:00:00.000Z';
const occurrence = (id: string, time = timestamp) => ({
  source: 'wallpaperdb/test',
  id,
  occurredAt: time,
});
const colors = colorFixture.descriptor;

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

  const deletion = (id: string): ProjectionChange => ({
    _tag: 'WallpaperDeleted',
    wallpaperId: id,
    occurrence: occurrence(`deleted-${id}`),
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
    return record(deletion(id));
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

  it.each([
    {
      name: 'a newer publication',
      stale: (id: string) =>
        record({ ...published(id, '2099-01-01T00:00:00.000Z'), profileId: id }),
    },
    {
      name: 'newer color measurements',
      stale: (id: string) => addColors(id, colors, '2099-01-01T00:00:00.000Z'),
    },
    { name: 'a repeated deletion', stale: (id: string) => remove(id) },
  ])('ignores $name after the deletion', async ({ name, stale }) => {
    const id = `stale-${name.replaceAll(' ', '-')}`;
    await publish(id);
    await addColors(id);
    await remove(id);
    const deleted = await stored(id);
    expect(await stale(id)).toEqual({ _tag: 'Ignored' });
    expect(await stored(id)).toEqual(deleted);
    expect(await get(id)).toBeNull();
  });

  it('keeps a wallpaper deleted when its deletion arrives before every other event', async () => {
    const id = 'deleted-first';
    expect(await remove(id)).toEqual({ _tag: 'Completed' });
    await record({ ...published(id), profileId: id });
    await record(announced(`asset-${id}`, '1', originalOnly));
    await addColors(id);
    expect(await stored(id)).toEqual(tombstone(id));
    expect(await get(id)).toBeNull();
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

  effectIt.effect('sweeps a tombstone 14 days after it was stored, and no live wallpaper', () =>
    Effect.gen(function* () {
      const id = 'swept';
      const exists = Effect.promise(async () => {
        const index = searchFixture.options.wallpaperIndex;
        return (await client.exists({ index, id })).body;
      });
      yield* Effect.promise(() => publish('not-swept'));
      // Every other tombstone here was stored later than the test clock ever reaches.
      yield* project.record(deletion(id));
      expect((yield* Effect.promise(() => stored(id))).deletedAt).toBe(
        DateTime.formatIso(yield* DateTime.now)
      );
      yield* TestClock.adjust('10 days');
      expect(yield* project.record(deletion(id))).toEqual({ _tag: 'Ignored' });
      yield* TestClock.adjust('4 days');
      yield* TestClock.adjust(-1);
      expect(yield* fixture.retention.sweep()).toBe(0);
      expect(yield* exists).toBe(true);
      yield* TestClock.adjust(1);
      expect(yield* fixture.retention.sweep()).toBe(1);
      expect(yield* exists).toBe(false);
      expect(yield* Effect.promise(() => get('not-swept'))).not.toBeNull();
    })
  );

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
