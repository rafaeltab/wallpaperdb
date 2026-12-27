import { Effect } from 'effect';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import prototype from '../dsl/domain/color-reference.js';
import {
  buildAssetCapabilitiesAnnounced,
  buildAssetColorsMeasured,
  buildWallpaperDeleted,
  buildWallpaperPublished,
} from '../dsl/domain/events.js';
import { holdFirstWrite } from '../dsl/protocols/held-writes.js';
import { acquireSearchFixture } from '../search-fixture.js';
import { gatewayDsl } from '../dsl/index.js';
import { drivenAdapterIntegrationTests } from '../tags.js';

const time = '2026-01-01T00:00:00.000Z';
const later = '2026-02-01T00:00:00.000Z';

describe('Asset color projection', drivenAdapterIntegrationTests, () => {
  const store = gatewayDsl.openSearch.live();
  beforeAll(() => store.connect(), gatewayDsl.openSearch.setupTimeout);
  afterAll(() => store.disconnect());

  const reference = (id: string) => buildWallpaperPublished(id);
  const deleted = (id: string) => buildWallpaperDeleted(id);
  const colors = (id: string, name = 'red', occurredAt = time, sourceId = `source-${id}`) =>
    buildAssetColorsMeasured(`asset-${id}`, sourceId, { occurredAt, name });
  const terminal = (id: string) => buildAssetCapabilitiesAnnounced(`asset-${id}`, '9', 'terminal');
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
    expect(await store.record(first)).toEqual({ _tag: 'Completed' });
    expect((await store.readWallpaperSource(id))?.colorReady).toBeUndefined();
    expect(await store.record(second)).toEqual({ _tag: 'Completed' });
    expect(await store.readWallpaperSource(id)).toMatchObject(snapshot(id));
    expect(await store.record(first)).toEqual({ _tag: 'Ignored' });
    expect(await store.record(second)).toEqual({ _tag: 'Ignored' });
  });

  it('joins once when both halves arrive together', async () => {
    const id = 'together';
    await Promise.all([
      store.record(reference(id)),
      store.record(colors(id)),
      store.record(colors(id)),
    ]);
    expect(await store.readWallpaperSource(id)).toMatchObject(snapshot(id));
  });

  it('never joins colors of another Source of the same Asset', async () => {
    const id = 'another-source';
    await store.recordAll([reference(id), colors(id, 'dark-red', time, 'source-replacement')]);
    expect((await store.readWallpaperSource(id))?.colorReady).toBeUndefined();
    await store.recordAll([colors(id), colors(id, 'dark-red', later, 'source-replacement')]);
    expect(await store.readWallpaperSource(id)).toMatchObject(snapshot(id));
  });

  it('keeps colors through a later measurement without a higher revision', async () => {
    const id = 'final';
    await store.recordAll([reference(id), colors(id)]);
    expect(await store.record(colors(id, 'dark-red', later))).toEqual({ _tag: 'Ignored' });
    expect(await store.readWallpaperSource(id)).toMatchObject(snapshot(id));
  });

  it('completes a join that stopped before the Wallpaper was written', async () => {
    const id = 'interrupted';
    await store.recordAll([reference(id), colors(id)]);
    await store.deleteDocument(store.options.wallpaperIndex, id);
    expect(await store.record(colors(id))).toEqual({ _tag: 'Completed' });
    expect(await store.readWallpaperSource(id)).toMatchObject(snapshot(id));
  });

  it('keeps a Wallpaper hidden until it is otherwise eligible, then ranks it by its colors', async () => {
    const id = 'hidden';
    const byOneOwner = (wallpaper: string) => ({ ...reference(wallpaper), profileId: 'owner' });
    await store.recordAll([byOneOwner(id), colors(id)]);
    expect(await store.readWallpaper(id)).toBeNull();

    await store.record(buildAssetCapabilitiesAnnounced(`asset-${id}`, '1'));
    expect(await store.readWallpaper(id)).toMatchObject({ wallpaperId: id, profileId: 'owner' });

    const darker = 'hidden-darker';
    await store.recordAll([
      byOneOwner(darker),
      colors(darker, 'dark-red'),
      buildAssetCapabilitiesAnnounced(`asset-${darker}`, '1'),
    ]);

    const [red, darkRed] = ['red', 'dark-red'].map(
      (name) => prototype.cases.find((value) => value.name === name)?.utilities ?? {}
    );
    const key = Object.keys(red).find((name) => red[name] > darkRed[name] && darkRed[name] > 0);
    if (!key) throw new Error('Expected a utility that ranks red first');

    const { entries } = await store.searchWallpapers({
      size: 10,
      sortOrder: 'desc',
      profileId: 'owner',
      color: { targetCount: 1, utilities: [{ key, multiplicity: 1 }] },
    });
    expect(entries.map(({ wallpaper }) => wallpaper.wallpaperId)).toEqual([id, darker]);
  });

  it.each([
    ['its Wallpaper is deleted', deleted],
    ['the Asset ends', terminal],
  ])('removes every color record of an Asset when %s, and keeps them out', async (name, end) => {
    const id = `removed-${name.length}`;
    const events = [
      reference(id),
      colors(id),
      colors(id, 'dark-red', later, 'source-replacement'),
      buildAssetCapabilitiesAnnounced(`asset-${id}`, '1'),
    ];
    await store.recordAll([...events, colors(`${id}-neighbor`)]);
    expect(await store.countColorRecords(`asset-${id}`)).toBe(2);

    expect(await store.record(end(id))).toEqual({ _tag: 'Completed' });
    expect(await store.countColorRecords(`asset-${id}`)).toBe(0);
    for (const event of [...events, end(id)]) {
      expect(await store.record(event)).toEqual({ _tag: 'Ignored' });
    }
    expect(await store.countColorRecords(`asset-${id}`)).toBe(0);
    expect(await store.countColorRecords(`asset-${id}-neighbor`)).toBe(1);
  });

  it('removes color records that no search could find yet when their Wallpaper is deleted', async () => {
    const ids = Array.from({ length: 10 }, (_, index) => `unsearchable-${index}`);
    for (const id of ids) {
      await store.record(reference(id));
      await store.record(colors(id));
      expect(await store.record(deleted(id))).toEqual({ _tag: 'Completed' });
    }
    for (const id of ids) expect(await store.countColorRecords(`asset-${id}`)).toBe(0);
  });

  it.each([
    ['colors, then the publication', (id: string) => [colors(id), reference(id)]],
    ['the publication, then colors', (id: string) => [reference(id), colors(id)]],
  ])('stores no colors when a deletion is followed by %s', async (order, late) => {
    const id = `late-${order.startsWith('colors') ? 'colors' : 'reference'}`;
    expect(await store.record(deleted(id))).toEqual({ _tag: 'Completed' });
    for (const event of late(id)) expect(await store.record(event)).toEqual({ _tag: 'Ignored' });
    expect(await store.countColorRecords(`asset-${id}`)).toBe(0);
    expect(await store.readWallpaperSource(id)).toMatchObject({ deleted: true });
  });

  it('stays deleted when the Asset ends after its Wallpaper, and after the tombstone is gone', async () => {
    const id = 'both-ends';
    await store.recordAll([reference(id), colors(id), deleted(id), terminal(id)]);
    await store.deleteDocument(store.options.wallpaperIndex, id);
    for (const event of [
      reference(id),
      buildAssetCapabilitiesAnnounced(`asset-${id}`, '10'),
      colors(id),
    ]) {
      expect(await store.record(event)).toEqual({ _tag: 'Ignored' });
    }
    expect(await store.countColorRecords(`asset-${id}`)).toBe(0);
    expect(await store.readWallpaperSource(id)).toBeUndefined();
  });

  it.each([
    ['colors', 'its Wallpaper is deleted', colors, deleted],
    ['colors', 'the Asset ends', colors, terminal],
    ['a publication', 'its Wallpaper is deleted', reference, deleted],
    ['a publication', 'the Asset ends', reference, terminal],
  ])('leaves no record of %s being written when %s', async (kind, name, change, end) => {
    const id = `overtaken-${kind.length}-${name.length}`;
    const proxy = await holdFirstWrite(store.options.url, store.options.assetColorsIndex);
    const slow = await acquireSearchFixture({ ...store.options, url: proxy.url });
    try {
      const writing = Effect.runPromise(slow.project.record(change(id)));
      await proxy.held;
      await store.record(end(id));
      proxy.release();
      await writing;
      expect(await store.countColorRecords(`asset-${id}`)).toBe(0);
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
      await store.record(change(id));
      await store.refreshIndex(store.options.assetColorsIndex);
      const { body } = await store.client.search({
        index: store.options.assetColorsIndex,
        body: { query: { term: { assetId: `asset-${id}` } } },
      });
      const [left] = body.hits.hits;
      await store.record(deleted(id));
      await store.indexDocument(store.options.assetColorsIndex, left._id, left._source ?? {});
      await store.record(change(id));
      expect(await store.countColorRecords(`asset-${id}`)).toBe(0);
    }
  );

  it('deletes a Wallpaper whose Asset record this version cannot read', async () => {
    const id = 'unreadable-asset';
    await store.recordAll([reference(id), colors(id)]);
    await store.indexDocument(store.options.assetCapabilitiesIndex, `asset-${id}`, {
      assetId: `asset-${id}`,
      wallpaperId: id,
      terminal: false,
      snapshot: { other: 1 },
    });
    expect(await store.record(deleted(id))).toEqual({ _tag: 'Completed' });
    expect(await store.countColorRecords(`asset-${id}`)).toBe(0);
    expect(await store.record(colors(id))).toEqual({ _tag: 'Ignored' });
  });
});
