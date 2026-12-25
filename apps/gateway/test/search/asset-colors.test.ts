import { Client } from '@opensearch-project/opensearch';
import { Effect } from 'effect';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ProjectionChange } from '../../src/capabilities/projection/index.js';
import prototype from '../helpers/color-reference.js';
import { announced, deleted, published } from '../helpers/capabilities.js';
import { measuredAsset } from '../helpers/colors.js';
import { holdFirstWrite } from '../helpers/held-writes.js';
import { drivenAdapterIntegrationTests } from '../helpers/tags.js';
import {
  acquireSearchFixture,
  createSearchFixture,
  searchSetupTimeout,
} from '../search-fixture.js';

const time = '2026-01-01T00:00:00.000Z';
const later = '2026-02-01T00:00:00.000Z';

describe('Asset color projection', drivenAdapterIntegrationTests, () => {
  const search = createSearchFixture();
  let fixture: Awaited<ReturnType<typeof acquireSearchFixture>>;
  let client: Client;
  beforeAll(async () => {
    await search.connect();
    fixture = await acquireSearchFixture(search.options);
    client = new Client({ node: search.options.url });
  }, searchSetupTimeout);
  afterAll(async () => {
    await client?.close();
    await fixture?.dispose();
    await search.destroy();
  });

  const record = (change: ProjectionChange) => Effect.runPromise(fixture.project.record(change));
  const reference = published;
  const colors = (id: string, name = 'red', occurredAt = time, sourceId = `source-${id}`) =>
    measuredAsset(`asset-${id}`, sourceId, occurredAt, name);
  async function stored(id: string) {
    const { body } = await client.mget({
      index: search.options.wallpaperIndex,
      body: { ids: [id] },
    });
    return (body.docs[0] as { _source?: Record<string, unknown> })._source;
  }
  const snapshot = (id: string, name = 'red') => ({
    colorReady: 'linked-3-linear-10-v1',
    colorSnapshot: {
      descriptor: colors(id, name).descriptor,
      provenance: colors(id, name).provenance,
      original: { owner: 'asset', assetId: `asset-${id}`, sourceId: `source-${id}` },
    },
  });

  it.each([
    ['colors-first', [colors('colors-first'), reference('colors-first')]],
    ['reference-first', [reference('reference-first'), colors('reference-first')]],
  ])('joins one Wallpaper with its colors when they arrive %s', async (id, [first, second]) => {
    expect(await record(first)).toEqual({ _tag: 'Completed' });
    expect((await stored(id))?.colorReady).toBeUndefined();
    expect(await record(second)).toEqual({ _tag: 'Completed' });
    expect(await stored(id)).toMatchObject(snapshot(id));
    expect(await record(first)).toEqual({ _tag: 'Ignored' });
    expect(await record(second)).toEqual({ _tag: 'Ignored' });
  });

  it('joins once when both halves arrive together', async () => {
    const id = 'together';
    await Promise.all([record(reference(id)), record(colors(id)), record(colors(id))]);
    expect(await stored(id)).toMatchObject(snapshot(id));
  });

  it('never joins colors of another Source of the same Asset', async () => {
    const id = 'another-source';
    await record(reference(id));
    await record(colors(id, 'dark-red', time, 'source-replacement'));
    expect((await stored(id))?.colorReady).toBeUndefined();
    await record(colors(id));
    await record(colors(id, 'dark-red', later, 'source-replacement'));
    expect(await stored(id)).toMatchObject(snapshot(id));
  });

  it('keeps colors through a later measurement without a higher revision', async () => {
    const id = 'final';
    await record(reference(id));
    await record(colors(id));
    expect(await record(colors(id, 'dark-red', later))).toEqual({ _tag: 'Ignored' });
    expect(await stored(id)).toMatchObject(snapshot(id));
  });

  it('completes a join that stopped before the Wallpaper was written', async () => {
    const id = 'interrupted';
    await record(reference(id));
    await record(colors(id));
    await client.delete({ index: search.options.wallpaperIndex, id, refresh: true });
    expect(await record(colors(id))).toEqual({ _tag: 'Completed' });
    expect(await stored(id)).toMatchObject(snapshot(id));
  });

  it('keeps a Wallpaper hidden until it is otherwise eligible, then ranks it by its colors', async () => {
    const id = 'hidden';
    const byOneOwner = (wallpaper: string) => ({ ...reference(wallpaper), profileId: 'owner' });
    await record(byOneOwner(id));
    await record(colors(id));
    expect(await Effect.runPromise(fixture.adapter.read.wallpaper(id))).toBeNull();
    await record(announced(`asset-${id}`, '1'));
    expect(await Effect.runPromise(fixture.adapter.read.wallpaper(id))).toMatchObject({
      wallpaperId: id,
      profileId: 'owner',
    });
    const darker = 'hidden-darker';
    await record(byOneOwner(darker));
    await record(colors(darker, 'dark-red'));
    await record(announced(`asset-${darker}`, '1'));
    const [red, darkRed] = ['red', 'dark-red'].map(
      (name) => prototype.cases.find((value) => value.name === name)?.utilities ?? {}
    );
    const key = Object.keys(red).find((name) => red[name] > darkRed[name] && darkRed[name] > 0);
    if (!key) throw new Error('Expected a utility that ranks red first');
    const { entries } = await Effect.runPromise(
      fixture.adapter.read.search({
        size: 10,
        sortOrder: 'desc',
        profileId: 'owner',
        color: { targetCount: 1, utilities: [{ key, multiplicity: 1 }] },
      })
    );
    expect(entries.map(({ wallpaper }) => wallpaper.wallpaperId)).toEqual([id, darker]);
  });

  const colorRecords = async (id: string) => {
    const { body } = await client.search({
      index: search.options.assetColorsIndex,
      body: { query: { term: { assetId: `asset-${id}` } } },
    });
    return body.hits.hits.length;
  };
  const terminal = (id: string) => announced(`asset-${id}`, '9', 'terminal');

  it.each([
    ['its Wallpaper is deleted', deleted],
    ['the Asset ends', terminal],
  ])('removes every color record of an Asset when %s, and keeps them out', async (name, end) => {
    const id = `removed-${name.length}`;
    const events = [
      reference(id),
      colors(id),
      colors(id, 'dark-red', later, 'source-replacement'),
      announced(`asset-${id}`, '1'),
    ];
    for (const event of [...events, colors(`${id}-neighbor`)]) await record(event);
    expect(await colorRecords(id)).toBe(2);
    expect(await record(end(id))).toEqual({ _tag: 'Completed' });
    expect(await colorRecords(id)).toBe(0);
    for (const event of [...events, end(id)])
      expect(await record(event)).toEqual({ _tag: 'Ignored' });
    expect(await colorRecords(id)).toBe(0);
    expect(await colorRecords(`${id}-neighbor`)).toBe(1);
  });

  it.each([
    ['colors, then the publication', (id: string) => [colors(id), reference(id)]],
    ['the publication, then colors', (id: string) => [reference(id), colors(id)]],
  ])('stores no colors when a deletion is followed by %s', async (order, late) => {
    const id = `late-${order.startsWith('colors') ? 'colors' : 'reference'}`;
    expect(await record(deleted(id))).toEqual({ _tag: 'Completed' });
    for (const event of late(id)) expect(await record(event)).toEqual({ _tag: 'Ignored' });
    expect(await colorRecords(id)).toBe(0);
    expect(await stored(id)).toMatchObject({ deleted: true });
  });

  it('stays deleted when the Asset ends after its Wallpaper, and after the tombstone is gone', async () => {
    const id = 'both-ends';
    for (const event of [reference(id), colors(id), deleted(id), terminal(id)]) await record(event);
    await client.delete({ index: search.options.wallpaperIndex, id, refresh: true });
    for (const event of [reference(id), announced(`asset-${id}`, '10'), colors(id)])
      expect(await record(event)).toEqual({ _tag: 'Ignored' });
    expect(await colorRecords(id)).toBe(0);
    expect(await stored(id)).toBeUndefined();
  });

  it.each([
    ['colors', 'its Wallpaper is deleted', colors, deleted],
    ['colors', 'the Asset ends', colors, terminal],
    ['a publication', 'its Wallpaper is deleted', reference, deleted],
    ['a publication', 'the Asset ends', reference, terminal],
  ])('leaves no record of %s being written when %s', async (kind, name, change, end) => {
    const id = `overtaken-${kind.length}-${name.length}`;
    const proxy = await holdFirstWrite(search.options.url, search.options.assetColorsIndex);
    const slow = await acquireSearchFixture({ ...search.options, url: proxy.url });
    try {
      const writing = Effect.runPromise(slow.project.record(change(id)));
      await proxy.held;
      await record(end(id));
      proxy.release();
      await writing;
      expect(await colorRecords(id)).toBe(0);
    } finally {
      await slow.dispose();
      await proxy.close();
    }
  });

  it.each([
    ['its color event', 'event', colors],
    ['its publication', 'reference', reference],
  ])(
    'removes what a failed attempt left behind once %s is redelivered',
    async (_, name, change) => {
      const id = `left-behind-${name}`;
      await record(change(id));
      const { body } = await client.search({
        index: search.options.assetColorsIndex,
        body: { query: { term: { assetId: `asset-${id}` } } },
      });
      const [left] = body.hits.hits;
      await record(deleted(id));
      await client.index({
        index: search.options.assetColorsIndex,
        id: left._id,
        body: left._source ?? {},
        refresh: true,
      });
      await record(change(id));
      expect(await colorRecords(id)).toBe(0);
    }
  );

  it('protects an unversioned stored color measurement from an older delayed higher revision', async () => {
    const id = 'unversioned-upgrade';
    await record(reference(id));
    await record(colors(id, 'red', later));
    const { body } = await client.search({
      index: search.options.assetColorsIndex,
      body: { query: { term: { assetId: `asset-${id}` } } },
    });
    const [storedDoc] = body.hits.hits;
    const { revision: _removed, ...legacyMeasured } = storedDoc._source.measured;
    await client.index({
      index: search.options.assetColorsIndex,
      id: storedDoc._id,
      body: { ...storedDoc._source, measured: legacyMeasured },
      refresh: true,
    });
    expect(await record({ ...colors(id, 'dark-red', time), revision: 2 })).toEqual({
      _tag: 'Ignored',
    });
    const newest = '2026-01-03T00:00:00.000Z';
    expect(await record({ ...colors(id, 'dark-red', newest), revision: 2 })).toEqual({
      _tag: 'Completed',
    });
  });

  it('deletes a Wallpaper whose Asset record this version cannot read', async () => {
    const id = 'unreadable-asset';
    await record(reference(id));
    await record(colors(id));
    await client.index({
      index: search.options.assetCapabilitiesIndex,
      id: `asset-${id}`,
      body: { assetId: `asset-${id}`, wallpaperId: id, terminal: false, snapshot: { other: 1 } },
      refresh: true,
    });
    expect(await record(deleted(id))).toEqual({ _tag: 'Completed' });
    expect(await colorRecords(id)).toBe(0);
    expect(await record(colors(id))).toEqual({ _tag: 'Ignored' });
  });
});
