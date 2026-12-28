import { Effect } from 'effect';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import prototype from '../dsl/domain/color-reference.js';
import {
  buildAssetCapabilitiesAnnounced,
  buildAssetColorsMeasured,
  buildWallpaperDeleted,
  buildWallpaperPublished,
} from '../dsl/domain/events.js';
import { gatewayDsl } from '../dsl/index.js';
import { holdFirstWrite } from '../dsl/protocols/search-fault-proxies.js';
import { acquireSearchFixture } from '../search-fixture.js';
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
    ['colors-first', (id: string) => [colors(id), reference(id)] as const],
    ['reference-first', (id: string) => [reference(id), colors(id)] as const],
  ])('joins one Wallpaper with its colors when they arrive %s', async (_order, build) => {
    const ids = store.aliases();
    const id = ids.wallpaper('joined');
    const [first, second] = build(id);
    await store.expectRecordedCompleted(first);
    expect((await store.readWallpaperSource(id))?.colorReady).toBeUndefined();
    await store.expectRecordedCompleted(second);
    expect(await store.readWallpaperSource(id)).toMatchObject(snapshot(id));
    await store.expectRecordedIgnored(first);
    await store.expectRecordedIgnored(second);
  });

  it('joins once when both halves arrive together', async () => {
    const ids = store.aliases();
    const id = ids.wallpaper('together');
    await Promise.all([
      store.record(reference(id)),
      store.record(colors(id)),
      store.record(colors(id)),
    ]);
    expect(await store.readWallpaperSource(id)).toMatchObject(snapshot(id));
  });

  it('never joins colors of another Source of the same Asset', async () => {
    const ids = store.aliases();
    const id = ids.wallpaper('kept');
    const replacement = ids.source('replacement');
    await store.recordAll([reference(id), colors(id, 'dark-red', time, replacement)]);
    expect((await store.readWallpaperSource(id))?.colorReady).toBeUndefined();
    await store.recordAll([colors(id), colors(id, 'dark-red', later, replacement)]);
    expect(await store.readWallpaperSource(id)).toMatchObject(snapshot(id));
  });

  it('keeps colors through a later measurement without a higher revision', async () => {
    const ids = store.aliases();
    const id = ids.wallpaper('final');
    await store.recordAll([reference(id), colors(id)]);
    await store.expectRecordedIgnored(colors(id, 'dark-red', later));
    expect(await store.readWallpaperSource(id)).toMatchObject(snapshot(id));
  });

  it('completes a join that stopped before the Wallpaper was written', async () => {
    const ids = store.aliases();
    const id = ids.wallpaper('interrupted');
    await store.recordAll([reference(id), colors(id)]);
    await store.deleteDocument(store.options.wallpaperIndex, id);
    await store.expectRecordedCompleted(colors(id));
    expect(await store.readWallpaperSource(id)).toMatchObject(snapshot(id));
  });

  it('keeps a Wallpaper hidden until it is otherwise eligible, then ranks it by its colors', async () => {
    const ids = store.aliases();
    const owner = ids.profile('owner');
    const id = ids.wallpaper('hidden');
    const byOneOwner = (wallpaper: string) => ({ ...reference(wallpaper), profileId: owner });
    await store.recordAll([byOneOwner(id), colors(id)]);
    await store.expectWallpaperAbsent(id);

    await store.record(buildAssetCapabilitiesAnnounced(`asset-${id}`, '1'));
    await store.expectWallpaperVisible(id, { wallpaperId: id, profileId: owner });

    const darker = ids.wallpaper('darker');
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

    await store.expectRankedWallpapers([id, darker], {
      profileId: owner,
      color: { targetCount: 1, utilities: [{ key, multiplicity: 1 }] },
    });
  });

  it.each([
    ['its Wallpaper is deleted', deleted],
    ['the Asset ends', terminal],
  ])('removes every color record of an Asset when %s, and keeps them out', async (_name, end) => {
    const ids = store.aliases();
    const id = ids.wallpaper('removed');
    const neighbor = ids.wallpaper('neighbor');
    const events = [
      reference(id),
      colors(id),
      colors(id, 'dark-red', later, ids.source('replacement')),
      buildAssetCapabilitiesAnnounced(`asset-${id}`, '1'),
    ];
    await store.recordAll([...events, colors(neighbor)]);
    await store.expectColorRecordCount(`asset-${id}`, 2);

    await store.expectRecordedCompleted(end(id));
    await store.expectColorRecordCount(`asset-${id}`, 0);
    for (const event of [...events, end(id)]) {
      await store.expectRecordedIgnored(event);
    }
    await store.expectColorRecordCount(`asset-${id}`, 0);
    await store.expectColorRecordCount(`asset-${neighbor}`, 1);
  });

  it('removes color records that no search could find yet when their Wallpaper is deleted', async () => {
    const ids = store.aliases();
    const wallpapers = Array.from({ length: 10 }, (_, index) =>
      ids.wallpaper(`unsearchable-${index}`)
    );
    for (const id of wallpapers) {
      await store.record(reference(id));
      await store.record(colors(id));
      await store.expectRecordedCompleted(deleted(id));
    }
    for (const id of wallpapers) await store.expectColorRecordCount(`asset-${id}`, 0);
  });

  it.each([
    ['colors, then the publication', (id: string) => [colors(id), reference(id)]],
    ['the publication, then colors', (id: string) => [reference(id), colors(id)]],
  ])('stores no colors when a deletion is followed by %s', async (_order, late) => {
    const ids = store.aliases();
    const id = ids.wallpaper('deleted');
    await store.expectRecordedCompleted(deleted(id));
    for (const event of late(id)) await store.expectRecordedIgnored(event);
    await store.expectColorRecordCount(`asset-${id}`, 0);
    await store.expectTombstonedWallpaper(id);
  });

  it('stays deleted when the Asset ends after its Wallpaper, and after the tombstone is gone', async () => {
    const ids = store.aliases();
    const id = ids.wallpaper('both-ends');
    await store.recordAll([reference(id), colors(id), deleted(id), terminal(id)]);
    await store.deleteDocument(store.options.wallpaperIndex, id);
    for (const event of [
      reference(id),
      buildAssetCapabilitiesAnnounced(`asset-${id}`, '10'),
      colors(id),
    ]) {
      await store.expectRecordedIgnored(event);
    }
    await store.expectColorRecordCount(`asset-${id}`, 0);
    await store.expectWallpaperSourceAbsent(id);
  });

  it.each([
    ['colors', 'its Wallpaper is deleted', colors, deleted],
    ['colors', 'the Asset ends', colors, terminal],
    ['a publication', 'its Wallpaper is deleted', reference, deleted],
    ['a publication', 'the Asset ends', reference, terminal],
  ])('leaves no record of %s being written when %s', async (_kind, _name, change, end) => {
    const ids = store.aliases();
    const id = ids.wallpaper('overtaken');
    const proxy = await holdFirstWrite(store.options.url, store.options.assetColorsIndex);
    const slow = await acquireSearchFixture({ ...store.options, url: proxy.url });
    try {
      const writing = Effect.runPromise(slow.project.record(change(id)));
      await proxy.held;
      await store.record(end(id));
      proxy.release();
      await writing;
      await store.expectColorRecordCount(`asset-${id}`, 0);
    } finally {
      await slow.dispose();
      await proxy.close();
    }
  });

  it.each([
    ['its color event', colors],
    ['its publication', reference],
  ])('removes what a failed attempt left behind once %s is redelivered', async (_label, change) => {
    const ids = store.aliases();
    const id = ids.wallpaper('left-behind');
    await store.record(change(id));
    const left = await store.findAssetColorRecord(`asset-${id}`);
    if (!left) throw new Error('Expected stored asset color record');
    await store.record(deleted(id));
    await store.indexDocument(store.options.assetColorsIndex, left.id, left.source);
    await store.record(change(id));
    await store.expectColorRecordCount(`asset-${id}`, 0);
  });

  it('deletes a Wallpaper whose Asset record this version cannot read', async () => {
    const ids = store.aliases();
    const id = ids.wallpaper('unreadable');
    await store.recordAll([reference(id), colors(id)]);
    await store.indexDocument(store.options.assetCapabilitiesIndex, `asset-${id}`, {
      assetId: `asset-${id}`,
      wallpaperId: id,
      terminal: false,
      snapshot: { other: 1 },
    });
    await store.expectRecordedCompleted(deleted(id));
    await store.expectColorRecordCount(`asset-${id}`, 0);
    await store.expectRecordedIgnored(colors(id));
  });
});
