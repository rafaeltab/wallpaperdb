import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { emptyDelivery, originalOnlyDelivery, qualifiedDelivery } from '../dsl/domain/assets.js';
import {
  buildAssetCapabilitiesAnnounced,
  buildAssetColorsMeasured,
  buildWallpaperPublished,
} from '../dsl/domain/events.js';
import { acquireSearchFixture } from '../search-fixture.js';
import { gatewayDsl } from '../dsl/index.js';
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
  const found = async (id: string) =>
    (
      await store.searchWallpapers({ size: 10, sortOrder: 'asc', profileId: `owner-${id}` })
    ).entries.map(({ wallpaper }) => wallpaper);
  const expectHidden = async (id: string) => {
    expect(await store.readWallpaper(id)).toBeNull();
    expect(await found(id)).toEqual([]);
  };

  it.each([
    ['published-first', [published('published-first'), capabilities('published-first')]],
    ['delivery-first', [capabilities('delivery-first'), published('delivery-first')]],
  ])('returns a Wallpaper once both facts arrived: %s', async (id, [first, second]) => {
    expect(await store.record(first)).toEqual({ _tag: 'Completed' });
    await expectHidden(id);
    expect(await store.record(second)).toEqual({ _tag: 'Completed' });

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
    expect(await store.readWallpaper(id)).toEqual(expected);
    expect(await found(id)).toEqual([expected]);
    expect(await store.record(first)).toEqual({ _tag: 'Ignored' });
    expect(await store.record(second)).toEqual({ _tag: 'Ignored' });
    expect(await store.readWallpaper(id)).toEqual(expected);
  });

  it('returns a Wallpaper when both facts arrive together', async () => {
    const id = 'together';
    await Promise.all([
      store.record(published(id)),
      store.record(capabilities(id)),
      store.record(published(id)),
    ]);
    expect(await found(id)).toHaveLength(1);
  });

  it('names the native size and limits behind every output', async () => {
    const id = 'coverage';
    await store.recordAll([published(id), capabilities(id, '1', qualifiedDelivery)]);
    const [limits] = qualifiedDelivery.limits;
    expect((await store.readWallpaper(id))?.asset?.capabilities[0]?.coverage).toEqual([
      { width: 3200, height: 1800, limits },
      { width: 1600, height: 900, limits },
    ]);
  });

  it('follows delivery in both directions and keeps the numerically highest revision', async () => {
    const id = 'revisions';
    await store.recordAll([published(id), capabilities(id, '9', emptyDelivery)]);
    await expectHidden(id);

    expect(await store.record(capabilities(id, '10', qualifiedDelivery))).toEqual({
      _tag: 'Completed',
    });
    const current = await store.readWallpaper(id);
    expect(current?.asset?.capabilities).toHaveLength(2);

    for (const older of [
      capabilities(id, '9', emptyDelivery),
      capabilities(id, '2', qualifiedDelivery),
      capabilities(id, '10', originalOnlyDelivery),
    ]) {
      expect(await store.record(older)).toEqual({ _tag: 'Ignored' });
    }
    expect(await store.readWallpaper(id)).toEqual(current);

    await store.recordAll([
      capabilities(id, '900719925474099301', originalOnlyDelivery),
      capabilities(id, '900719925474099300', qualifiedDelivery),
    ]);
    expect((await store.readWallpaper(id))?.asset?.capabilities).toHaveLength(1);

    await store.record(capabilities(id, '900719925474099302', emptyDelivery));
    await expectHidden(id);
  });

  it('removes an ended Wallpaper for good and forgets its contributor', async () => {
    const id = 'ended';
    const earlier = [
      published(id),
      capabilities(id, '1'),
      buildAssetColorsMeasured(`asset-${id}`, `source-${id}`),
      capabilities(id, '2', qualifiedDelivery),
      terminal(id),
    ];
    await store.recordAll(earlier);
    await expectHidden(id);

    const remains = await store.readWallpaperSource(id);
    expect(remains).toEqual({ wallpaperId: id, deleted: true, deletedAt: expect.any(String) });
    const ended = await store.readAssetSource(`asset-${id}`);
    expect(ended).toEqual({
      assetId: `asset-${id}`,
      wallpaperId: id,
      terminal: true,
      revision: '9',
      deletedAt: remains?.deletedAt,
    });

    for (const change of [...earlier, published(id, later), capabilities(id, '10')]) {
      expect(await store.record(change)).toEqual({ _tag: 'Ignored' });
    }
    await expectHidden(id);
    expect(await store.readWallpaperSource(id)).toEqual(remains);
    expect(await store.readAssetSource(`asset-${id}`)).toEqual(ended);
  });

  it('never creates a Wallpaper whose Asset ended first', async () => {
    const id = 'ended-first';
    await store.record(terminal(id, '1'));
    expect(await store.record(published(id))).toEqual({ _tag: 'Ignored' });
    await store.record(buildAssetColorsMeasured(`asset-${id}`, `source-${id}`));
    expect(await store.readWallpaperSource(id)).toBeUndefined();
    expect(JSON.stringify(await store.readAssetSource(`asset-${id}`))).not.toContain(`owner-${id}`);
  });

  it('does not bring back an ended Wallpaper after its own document is swept', async () => {
    const id = 'swept';
    const colors = buildAssetColorsMeasured(`asset-${id}`, `source-${id}`);
    await store.recordAll([published(id), capabilities(id), colors, terminal(id)]);
    await store.deleteDocument(store.options.wallpaperIndex, id);

    for (const change of [published(id), capabilities(id, '1'), colors]) {
      expect(await store.record(change)).toEqual({ _tag: 'Ignored' });
    }
    expect(await store.readWallpaperSource(id)).toBeUndefined();
    await expectHidden(id);

    await store.record(terminal(id));
    for (const change of [published(id), capabilities(id, '1'), colors]) {
      expect(await store.record(change)).toEqual({ _tag: 'Ignored' });
    }
    expect(await store.readWallpaperSource(id)).toEqual({
      wallpaperId: id,
      deleted: true,
      deletedAt: expect.any(String),
    });
    await expectHidden(id);
  });

  it('completes a removal that stopped before the Wallpaper was replaced', async () => {
    const id = 'interrupted';
    await store.recordAll([published(id), capabilities(id)]);
    const before = await store.readWallpaperSource(id);
    await store.record(terminal(id));

    for (const repeated of [terminal(id), published(id)]) {
      await store.indexDocument(store.options.wallpaperIndex, id, before ?? {});
      expect(await store.readWallpaper(id)).not.toBeNull();
      expect(await store.record(repeated)).toEqual({ _tag: 'Completed' });
      expect(await store.readWallpaperSource(id)).toMatchObject({ deleted: true });
    }
  });

  it('completes a publication that stopped before the Wallpaper was written', async () => {
    const id = 'unfinished';
    await store.recordAll([published(id), capabilities(id)]);
    await store.deleteDocument(store.options.wallpaperIndex, id);
    expect(await store.record(published(id))).toEqual({ _tag: 'Completed' });
    expect(await found(id)).toHaveLength(1);
  });

  it('adds the Asset facts and owner versions to a wallpaper index from before them', async () => {
    const options = {
      ...store.options,
      wallpaperIndex: store.search.index('earlier_wallpapers'),
      assetCapabilitiesIndex: store.search.index('earlier_asset_capabilities'),
    };
    const { body } = await store.client.indices.getMapping({ index: store.options.wallpaperIndex });
    const { _source, properties } = body[store.options.wallpaperIndex].mappings;
    const { asset, deleted, deletedAt, wpVer, colorVer, ...earlier } = properties;
    await store.client.indices.create({
      index: options.wallpaperIndex,
      body: {
        settings: { 'index.mapping.total_fields.limit': 10100 },
        mappings: { _source, properties: earlier },
      },
    });
    const upgraded = await acquireSearchFixture(options);
    try {
      const mapping = await store.client.indices.getMapping({ index: options.wallpaperIndex });
      expect(mapping.body[options.wallpaperIndex].mappings.properties).toMatchObject({
        asset,
        deleted,
        deletedAt,
        wpVer: { type: 'long' },
        colorVer: { type: 'long' },
      });
    } finally {
      await upgraded.dispose();
    }
  });
});
