import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  colors,
  deleted,
  later,
  reference,
  removesUnsearchableColorsContract,
  snapshot,
  terminal,
  time,
} from './dsl/contracts/asset-colors-contract.js';
import { buildAssetCapabilitiesAnnounced } from './dsl/domain/events.js';
import { gatewayDsl } from './dsl/index.js';
import { drivenAdapterIntegrationTests } from './tags.js';

describe('Asset color projection (controlled server)', drivenAdapterIntegrationTests, () => {
  const store = gatewayDsl.openSearch.controlled();
  beforeAll(() => store.connect(), gatewayDsl.openSearch.setupTimeout);
  afterAll(() => store.disconnect());

  removesUnsearchableColorsContract(store);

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
});
