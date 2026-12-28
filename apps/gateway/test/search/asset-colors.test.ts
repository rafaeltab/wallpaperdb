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
import type { AliasedOpenSearchDsl } from '../dsl/opensearch-dsl.js';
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
  const snapshot = ({ aliases }: AliasedOpenSearchDsl, id: string, name = 'red') => ({
    colorReady: 'linked-3-linear-10-v1',
    colorSnapshot: {
      descriptor: colors(id, name).descriptor,
      provenance: colors(id, name).provenance,
      original: {
        owner: 'asset',
        assetId: aliases.asset(`asset-${id}`),
        sourceId: aliases.source(`source-${id}`),
      },
    },
  });

  it.each([
    ['colors-first', (id: string) => [colors(id), reference(id)] as const],
    ['reference-first', (id: string) => [reference(id), colors(id)] as const],
  ])('joins one Wallpaper with its colors when they arrive %s', async (_order, build) => {
    const scope = store.scoped();
    const id = 'joined';
    const [first, second] = build(id);
    await scope.expectRecordedCompleted(first);
    expect((await scope.readWallpaperSource(id))?.colorReady).toBeUndefined();
    await scope.expectRecordedCompleted(second);
    expect(await scope.readWallpaperSource(id)).toMatchObject(snapshot(scope, id));
    await scope.expectRecordedIgnored(first);
    await scope.expectRecordedIgnored(second);
  });

  it('joins once when both halves arrive together', async () => {
    const scope = store.scoped();
    const id = 'together';
    await Promise.all([
      scope.record(reference(id)),
      scope.record(colors(id)),
      scope.record(colors(id)),
    ]);
    expect(await scope.readWallpaperSource(id)).toMatchObject(snapshot(scope, id));
  });

  it('never joins colors of another Source of the same Asset', async () => {
    const scope = store.scoped();
    const id = 'kept';
    const replacement = 'replacement';
    await scope.recordAll([reference(id), colors(id, 'dark-red', time, replacement)]);
    expect((await scope.readWallpaperSource(id))?.colorReady).toBeUndefined();
    await scope.recordAll([colors(id), colors(id, 'dark-red', later, replacement)]);
    expect(await scope.readWallpaperSource(id)).toMatchObject(snapshot(scope, id));
  });

  it('keeps colors through a later measurement without a higher revision', async () => {
    const scope = store.scoped();
    const id = 'final';
    await scope.recordAll([reference(id), colors(id)]);
    await scope.expectRecordedIgnored(colors(id, 'dark-red', later));
    expect(await scope.readWallpaperSource(id)).toMatchObject(snapshot(scope, id));
  });

  it('completes a join that stopped before the Wallpaper was written', async () => {
    const scope = store.scoped();
    const id = 'interrupted';
    await scope.recordAll([reference(id), colors(id)]);
    await scope.deleteWallpaperDocument(id);
    await scope.expectRecordedCompleted(colors(id));
    expect(await scope.readWallpaperSource(id)).toMatchObject(snapshot(scope, id));
  });

  it('keeps a Wallpaper hidden until it is otherwise eligible, then ranks it by its colors', async () => {
    const scope = store.scoped();
    const owner = 'owner';
    const id = 'hidden';
    const byOneOwner = (wallpaper: string) => ({ ...reference(wallpaper), profileId: owner });
    await scope.recordAll([byOneOwner(id), colors(id)]);
    await scope.expectWallpaperAbsent(id);

    await scope.record(buildAssetCapabilitiesAnnounced(`asset-${id}`, '1'));
    await scope.expectWallpaperVisible(id, { wallpaperId: id, profileId: owner });

    const darker = 'darker';
    await scope.recordAll([
      byOneOwner(darker),
      colors(darker, 'dark-red'),
      buildAssetCapabilitiesAnnounced(`asset-${darker}`, '1'),
    ]);

    const [red, darkRed] = ['red', 'dark-red'].map(
      (name) => prototype.cases.find((value) => value.name === name)?.utilities ?? {}
    );
    const key = Object.keys(red).find((name) => red[name] > darkRed[name] && darkRed[name] > 0);
    if (!key) throw new Error('Expected a utility that ranks red first');

    await scope.expectRankedWallpapers([id, darker], {
      profileId: owner,
      color: { targetCount: 1, utilities: [{ key, multiplicity: 1 }] },
    });
  });

  it.each([
    ['its Wallpaper is deleted', deleted],
    ['the Asset ends', terminal],
  ])('removes every color record of an Asset when %s, and keeps them out', async (_name, end) => {
    const scope = store.scoped();
    const id = 'removed';
    const neighbor = 'neighbor';
    const events = [
      reference(id),
      colors(id),
      colors(id, 'dark-red', later, 'replacement'),
      buildAssetCapabilitiesAnnounced(`asset-${id}`, '1'),
    ];
    await scope.recordAll([...events, colors(neighbor)]);
    await scope.expectColorRecordCount(`asset-${id}`, 2);

    await scope.expectRecordedCompleted(end(id));
    await scope.expectColorRecordCount(`asset-${id}`, 0);
    for (const event of [...events, end(id)]) {
      await scope.expectRecordedIgnored(event);
    }
    await scope.expectColorRecordCount(`asset-${id}`, 0);
    await scope.expectColorRecordCount(`asset-${neighbor}`, 1);
  });

  it('removes color records that no search could find yet when their Wallpaper is deleted', async () => {
    const scope = store.scoped();
    const wallpapers = Array.from({ length: 10 }, (_, index) => `unsearchable-${index}`);
    for (const id of wallpapers) {
      await scope.record(reference(id));
      await scope.record(colors(id));
      await scope.expectRecordedCompleted(deleted(id));
    }
    for (const id of wallpapers) await scope.expectColorRecordCount(`asset-${id}`, 0);
  });

  it.each([
    ['colors, then the publication', (id: string) => [colors(id), reference(id)]],
    ['the publication, then colors', (id: string) => [reference(id), colors(id)]],
  ])('stores no colors when a deletion is followed by %s', async (_order, late) => {
    const scope = store.scoped();
    const id = 'deleted';
    await scope.expectRecordedCompleted(deleted(id));
    for (const event of late(id)) await scope.expectRecordedIgnored(event);
    await scope.expectColorRecordCount(`asset-${id}`, 0);
    await scope.expectTombstonedWallpaper(id);
  });

  it('stays deleted when the Asset ends after its Wallpaper, and after the tombstone is gone', async () => {
    const scope = store.scoped();
    const id = 'both-ends';
    await scope.recordAll([reference(id), colors(id), deleted(id), terminal(id)]);
    await scope.deleteWallpaperDocument(id);
    for (const event of [
      reference(id),
      buildAssetCapabilitiesAnnounced(`asset-${id}`, '10'),
      colors(id),
    ]) {
      await scope.expectRecordedIgnored(event);
    }
    await scope.expectColorRecordCount(`asset-${id}`, 0);
    await scope.expectWallpaperSourceAbsent(id);
  });

  it.each([
    ['colors', 'its Wallpaper is deleted', colors, deleted],
    ['colors', 'the Asset ends', colors, terminal],
    ['a publication', 'its Wallpaper is deleted', reference, deleted],
    ['a publication', 'the Asset ends', reference, terminal],
  ])('leaves no record of %s being written when %s', async (_kind, _name, change, end) => {
    const scope = store.scoped();
    const id = 'overtaken';
    const proxy = await holdFirstWrite(store.options.url, store.options.assetColorsIndex);
    const slow = await acquireSearchFixture({ ...store.options, url: proxy.url });
    try {
      const writing = Effect.runPromise(scope.through(slow).project.record(change(id)));
      await proxy.held;
      await scope.record(end(id));
      proxy.release();
      await writing;
      await scope.expectColorRecordCount(`asset-${id}`, 0);
    } finally {
      await slow.dispose();
      await proxy.close();
    }
  });

  it.each([
    ['its color event', colors],
    ['its publication', reference],
  ])('removes what a failed attempt left behind once %s is redelivered', async (_label, change) => {
    const scope = store.scoped();
    const id = 'left-behind';
    await scope.record(change(id));
    const left = await store.findAssetColorRecord(scope.aliases.asset(`asset-${id}`));
    if (!left) throw new Error('Expected stored asset color record');
    await scope.record(deleted(id));
    await store.indexDocument(store.options.assetColorsIndex, left.id, left.source);
    await scope.record(change(id));
    await scope.expectColorRecordCount(`asset-${id}`, 0);
  });

  it('deletes a Wallpaper whose Asset record this version cannot read', async () => {
    const scope = store.scoped();
    const id = 'unreadable';
    const assetId = scope.aliases.asset(`asset-${id}`);
    await scope.recordAll([reference(id), colors(id)]);
    await store.indexDocument(store.options.assetCapabilitiesIndex, assetId, {
      assetId,
      wallpaperId: scope.aliases.wallpaper(id),
      terminal: false,
      snapshot: { other: 1 },
    });
    await scope.expectRecordedCompleted(deleted(id));
    await scope.expectColorRecordCount(`asset-${id}`, 0);
    await scope.expectRecordedIgnored(colors(id));
  });
});
