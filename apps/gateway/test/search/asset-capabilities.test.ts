import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { emptyDelivery, originalOnlyDelivery, qualifiedDelivery } from '../dsl/domain/assets.js';
import {
  buildAssetCapabilitiesAnnounced,
  buildAssetColorsMeasured,
  buildWallpaperPublished,
} from '../dsl/domain/events.js';
import { gatewayDsl } from '../dsl/index.js';
import { acquireSearchFixture } from '../search-fixture.js';
import { drivenAdapterIntegrationTests } from '../tags.js';

const later = '2026-02-01T00:00:00.000Z';

describe('Published Wallpapers and their Assets', drivenAdapterIntegrationTests, () => {
  const store = gatewayDsl.openSearch.live();
  beforeAll(() => store.connect(), gatewayDsl.openSearch.setupTimeout);
  afterAll(() => store.disconnect());

  const published = (id: string, occurredAt?: string) =>
    buildWallpaperPublished(id, { occurredAt });
  const capabilities = (id: string, revision = '1', delivery = originalOnlyDelivery) =>
    buildAssetCapabilitiesAnnounced(`asset-${id}`, revision, delivery);
  const terminal = (id: string, revision = '9') =>
    buildAssetCapabilitiesAnnounced(`asset-${id}`, revision, 'terminal');
  const expectHidden = (id: string) =>
    store.expectWallpaperAbsent(id, { profileId: `owner-${id}` });

  it.each([
    ['published-first', (id: string) => [published(id), capabilities(id)] as const],
    ['delivery-first', (id: string) => [capabilities(id), published(id)] as const],
  ])('returns a Wallpaper once both facts arrived: %s', async (_order, build) => {
    const ids = store.aliases();
    const id = ids.wallpaper('kept');
    const [first, second] = build(id);
    await store.expectRecordedCompleted(first);
    await expectHidden(id);
    await store.expectRecordedCompleted(second);

    const expected = {
      wallpaperId: id,
      profileId: `owner-${id}`,
      asset: {
        id: `asset-${id}`,
        capabilities: [
          {
            kind: 'original-only',
            format: 'png',
            motion: 'static',
            range: null,
            gamut: null,
            depth: null,
            alpha: 'opaque',
            coverage: [{ width: 1600, height: 900, limits: null }],
          },
        ],
      },
      uploadedAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    };
    await store.expectWallpaperVisible(id, expected, { exact: true });
    const listed = await store.expectVisibleWallpapers([id], { profileId: `owner-${id}` });
    expect(listed.entries.map(({ wallpaper }) => wallpaper)).toEqual([expected]);
    await store.expectRecordedIgnored(first);
    await store.expectRecordedIgnored(second);
    await store.expectWallpaperVisible(id, expected, { exact: true });
  });

  it('returns a Wallpaper when both facts arrive together', async () => {
    const ids = store.aliases();
    const id = ids.wallpaper('together');
    await Promise.all([
      store.record(published(id)),
      store.record(capabilities(id)),
      store.record(published(id)),
    ]);
    await store.expectVisibleWallpapers([id], { profileId: `owner-${id}` });
  });

  it('names the native size and limits behind every output', async () => {
    const ids = store.aliases();
    const id = ids.wallpaper('coverage');
    await store.recordAll([published(id), capabilities(id, '1', qualifiedDelivery)]);
    const [limits] = qualifiedDelivery.limits;
    const wallpaper = await store.expectWallpaperVisible(id);
    expect(wallpaper.asset.capabilities[0]?.coverage).toEqual([
      { width: 3200, height: 1800, limits },
      { width: 1600, height: 900, limits },
    ]);
  });

  it('follows delivery in both directions and keeps the numerically highest revision', async () => {
    const ids = store.aliases();
    const id = ids.wallpaper('revisions');
    await store.recordAll([published(id), capabilities(id, '9', emptyDelivery)]);
    await expectHidden(id);

    await store.expectRecordedCompleted(capabilities(id, '10', qualifiedDelivery));
    const current = await store.expectWallpaperVisible(id);
    expect(current.asset.capabilities).toHaveLength(2);

    for (const older of [
      capabilities(id, '9', emptyDelivery),
      capabilities(id, '2', qualifiedDelivery),
      capabilities(id, '10', originalOnlyDelivery),
    ]) {
      await store.expectRecordedIgnored(older);
    }
    await store.expectWallpaperVisible(id, current, { exact: true });

    await store.recordAll([
      capabilities(id, '900719925474099301', originalOnlyDelivery),
      capabilities(id, '900719925474099300', qualifiedDelivery),
    ]);
    expect((await store.expectWallpaperVisible(id)).asset.capabilities).toHaveLength(1);

    await store.record(capabilities(id, '900719925474099302', emptyDelivery));
    await expectHidden(id);
  });

  it('removes an ended Wallpaper for good and forgets its contributor', async () => {
    const ids = store.aliases();
    const id = ids.wallpaper('ended');
    const earlier = [
      published(id),
      capabilities(id, '1'),
      buildAssetColorsMeasured(`asset-${id}`, `source-${id}`),
      capabilities(id, '2', qualifiedDelivery),
      terminal(id),
    ];
    await store.recordAll(earlier);
    await expectHidden(id);

    const remains = await store.expectTombstonedWallpaper(id);
    const ended = await store.readAssetSource(`asset-${id}`);
    expect(ended).toEqual({
      assetId: `asset-${id}`,
      wallpaperId: id,
      terminal: true,
      revision: '9',
      deletedAt: remains?.deletedAt,
    });

    for (const change of [...earlier, published(id, later), capabilities(id, '10')]) {
      await store.expectRecordedIgnored(change);
    }
    await expectHidden(id);
    expect(await store.readWallpaperSource(id)).toEqual(remains);
    expect(await store.readAssetSource(`asset-${id}`)).toEqual(ended);
  });

  it('never creates a Wallpaper whose Asset ended first', async () => {
    const ids = store.aliases();
    const id = ids.wallpaper('ended-first');
    await store.record(terminal(id, '1'));
    await store.expectRecordedIgnored(published(id));
    await store.record(buildAssetColorsMeasured(`asset-${id}`, `source-${id}`));
    await store.expectWallpaperSourceAbsent(id);
    expect(JSON.stringify(await store.readAssetSource(`asset-${id}`))).not.toContain(`owner-${id}`);
  });

  it('does not bring back an ended Wallpaper after its own document is swept', async () => {
    const ids = store.aliases();
    const id = ids.wallpaper('swept');
    const colors = buildAssetColorsMeasured(`asset-${id}`, `source-${id}`);
    await store.recordAll([published(id), capabilities(id), colors, terminal(id)]);
    await store.deleteDocument(store.options.wallpaperIndex, id);

    for (const change of [published(id), capabilities(id, '1'), colors]) {
      await store.expectRecordedIgnored(change);
    }
    await store.expectWallpaperSourceAbsent(id);
    await expectHidden(id);

    await store.record(terminal(id));
    for (const change of [published(id), capabilities(id, '1'), colors]) {
      await store.expectRecordedIgnored(change);
    }
    await store.expectTombstonedWallpaper(id);
    await expectHidden(id);
  });

  it('completes a removal that stopped before the Wallpaper was replaced', async () => {
    const ids = store.aliases();
    const id = ids.wallpaper('interrupted');
    await store.recordAll([published(id), capabilities(id)]);
    const before = await store.readWallpaperSource(id);
    await store.record(terminal(id));

    for (const repeated of [terminal(id), published(id)]) {
      await store.indexDocument(store.options.wallpaperIndex, id, before ?? {});
      await store.expectWallpaperVisible(id);
      await store.expectRecordedCompleted(repeated);
      await store.expectTombstonedWallpaper(id);
    }
  });

  it('completes a publication that stopped before the Wallpaper was written', async () => {
    const ids = store.aliases();
    const id = ids.wallpaper('unfinished');
    await store.recordAll([published(id), capabilities(id)]);
    await store.deleteDocument(store.options.wallpaperIndex, id);
    await store.expectRecordedCompleted(published(id));
    await store.expectVisibleWallpapers([id], { profileId: `owner-${id}` });
  });

  it('adds the Asset facts and owner versions to a wallpaper index from before them', async () => {
    const ids = store.aliases();
    const options = {
      ...store.options,
      wallpaperIndex: store.search.index(ids.index('earlier-wallpapers')),
      assetCapabilitiesIndex: store.search.index(ids.index('earlier-asset-capabilities')),
    };
    const removed = await store.createWallpaperIndexWithoutFields(options.wallpaperIndex, [
      'asset',
      'deleted',
      'deletedAt',
      'wpVer',
      'colorVer',
    ]);
    const upgraded = await acquireSearchFixture(options);
    try {
      const mapping = await store.getIndexMapping(options.wallpaperIndex);
      expect(mapping.properties).toMatchObject({
        asset: removed.asset,
        deleted: removed.deleted,
        deletedAt: removed.deletedAt,
        wpVer: { type: 'long' },
        colorVer: { type: 'long' },
      });
    } finally {
      await upgraded.dispose();
    }
  });
});
