import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { emptyDelivery, originalOnlyDelivery, qualifiedDelivery } from '../dsl/domain/assets.js';
import {
  buildAssetCapabilitiesAnnounced,
  buildAssetColorsMeasured,
  buildWallpaperPublished,
} from '../dsl/domain/events.js';
import { gatewayDsl } from '../dsl/index.js';
import type { AliasedOpenSearchDsl } from '../dsl/opensearch-dsl.js';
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
  const expectHidden = (scope: AliasedOpenSearchDsl, id: string) =>
    scope.expectWallpaperAbsent(id, { profileId: `owner-${id}` });

  it.each([
    ['published-first', (id: string) => [published(id), capabilities(id)] as const],
    ['delivery-first', (id: string) => [capabilities(id), published(id)] as const],
  ])('returns a Wallpaper once both facts arrived: %s', async (_order, build) => {
    const scope = store.scoped();
    const id = 'kept';
    const [first, second] = build(id);
    await scope.expectRecordedCompleted(first);
    await expectHidden(scope, id);
    await scope.expectRecordedCompleted(second);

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
    await scope.expectWallpaperVisible(id, expected, { exact: true });
    const listed = await scope.expectVisibleWallpapers([id], { profileId: `owner-${id}` });
    expect(listed.entries.map(({ wallpaper }) => wallpaper)).toEqual([expected]);
    await scope.expectRecordedIgnored(first);
    await scope.expectRecordedIgnored(second);
    await scope.expectWallpaperVisible(id, expected, { exact: true });
  });

  it('returns a Wallpaper when both facts arrive together', async () => {
    const scope = store.scoped();
    const id = 'together';
    await Promise.all([
      scope.record(published(id)),
      scope.record(capabilities(id)),
      scope.record(published(id)),
    ]);
    await scope.expectVisibleWallpapers([id], { profileId: `owner-${id}` });
  });

  it('names the native size and limits behind every output', async () => {
    const scope = store.scoped();
    const id = 'coverage';
    await scope.recordAll([published(id), capabilities(id, '1', qualifiedDelivery)]);
    const [limits] = qualifiedDelivery.limits;
    const wallpaper = await scope.expectWallpaperVisible(id);
    expect(wallpaper.asset.capabilities[0]?.coverage).toEqual([
      { width: 3200, height: 1800, limits },
      { width: 1600, height: 900, limits },
    ]);
  });

  it('follows delivery in both directions and keeps the numerically highest revision', async () => {
    const scope = store.scoped();
    const id = 'revisions';
    await scope.recordAll([published(id), capabilities(id, '9', emptyDelivery)]);
    await expectHidden(scope, id);

    await scope.expectRecordedCompleted(capabilities(id, '10', qualifiedDelivery));
    const current = await scope.expectWallpaperVisible(id);
    expect(current.asset.capabilities).toHaveLength(2);

    for (const older of [
      capabilities(id, '9', emptyDelivery),
      capabilities(id, '2', qualifiedDelivery),
      capabilities(id, '10', originalOnlyDelivery),
    ]) {
      await scope.expectRecordedIgnored(older);
    }
    await scope.expectWallpaperVisible(id, current, { exact: true });

    await scope.recordAll([
      capabilities(id, '900719925474099301', originalOnlyDelivery),
      capabilities(id, '900719925474099300', qualifiedDelivery),
    ]);
    expect((await scope.expectWallpaperVisible(id)).asset.capabilities).toHaveLength(1);

    await scope.record(capabilities(id, '900719925474099302', emptyDelivery));
    await expectHidden(scope, id);
  });

  it('removes an ended Wallpaper for good and forgets its contributor', async () => {
    const scope = store.scoped();
    const id = 'ended';
    const earlier = [
      published(id),
      capabilities(id, '1'),
      buildAssetColorsMeasured(`asset-${id}`, `source-${id}`),
      capabilities(id, '2', qualifiedDelivery),
      terminal(id),
    ];
    await scope.recordAll(earlier);
    await expectHidden(scope, id);

    const remains = await scope.expectTombstonedWallpaper(id);
    const ended = await scope.readAssetSource(`asset-${id}`);
    expect(ended).toEqual({
      assetId: scope.aliases.asset(`asset-${id}`),
      wallpaperId: scope.aliases.wallpaper(id),
      terminal: true,
      revision: '9',
      deletedAt: remains?.deletedAt,
    });

    for (const change of [...earlier, published(id, later), capabilities(id, '10')]) {
      await scope.expectRecordedIgnored(change);
    }
    await expectHidden(scope, id);
    expect(await scope.readWallpaperSource(id)).toEqual(remains);
    expect(await scope.readAssetSource(`asset-${id}`)).toEqual(ended);
  });

  it('never creates a Wallpaper whose Asset ended first', async () => {
    const scope = store.scoped();
    const id = 'ended-first';
    await scope.record(terminal(id, '1'));
    await scope.expectRecordedIgnored(published(id));
    await scope.record(buildAssetColorsMeasured(`asset-${id}`, `source-${id}`));
    await scope.expectWallpaperSourceAbsent(id);
    expect(JSON.stringify(await scope.readAssetSource(`asset-${id}`))).not.toContain(
      scope.aliases.profile(`owner-${id}`)
    );
  });

  it('does not bring back an ended Wallpaper after its own document is swept', async () => {
    const scope = store.scoped();
    const id = 'swept';
    const colors = buildAssetColorsMeasured(`asset-${id}`, `source-${id}`);
    await scope.recordAll([published(id), capabilities(id), colors, terminal(id)]);
    await scope.deleteWallpaperDocument(id);

    for (const change of [published(id), capabilities(id, '1'), colors]) {
      await scope.expectRecordedIgnored(change);
    }
    await scope.expectWallpaperSourceAbsent(id);
    await expectHidden(scope, id);

    await scope.record(terminal(id));
    for (const change of [published(id), capabilities(id, '1'), colors]) {
      await scope.expectRecordedIgnored(change);
    }
    await scope.expectTombstonedWallpaper(id);
    await expectHidden(scope, id);
  });

  it('completes a removal that stopped before the Wallpaper was replaced', async () => {
    const scope = store.scoped();
    const id = 'interrupted';
    await scope.recordAll([published(id), capabilities(id)]);
    const before = await scope.readWallpaperSource(id);
    await scope.record(terminal(id));

    for (const repeated of [terminal(id), published(id)]) {
      await scope.indexWallpaperDocument(id, before ?? {});
      await scope.expectWallpaperVisible(id);
      await scope.expectRecordedCompleted(repeated);
      await scope.expectTombstonedWallpaper(id);
    }
  });

  it('completes a publication that stopped before the Wallpaper was written', async () => {
    const scope = store.scoped();
    const id = 'unfinished';
    await scope.recordAll([published(id), capabilities(id)]);
    await scope.deleteWallpaperDocument(id);
    await scope.expectRecordedCompleted(published(id));
    await scope.expectVisibleWallpapers([id], { profileId: `owner-${id}` });
  });

  it('adds the Asset facts and owner versions to a wallpaper index from before them', async () => {
    const scope = store.scoped();
    const options = {
      ...store.options,
      wallpaperIndex: scope.index('earlier-wallpapers'),
      assetCapabilitiesIndex: scope.index('earlier-asset-capabilities'),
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
