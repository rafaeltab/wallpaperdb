import { describe, expect, it } from 'vitest';
import { DEFAULT_TIMESTAMP } from './dsl/domain/catalogue.js';
import { buildAssetColorsMeasured, buildCloudEvent } from './dsl/domain/events.js';
import { gatewayDsl } from './dsl/index.js';
import { drivingAdapterUnitTests } from './tags.js';

const measured = buildAssetColorsMeasured('asset-1', 'source-1', { occurredAt: DEFAULT_TIMESTAMP });
const published = buildCloudEvent({
  source: 'https://wallpaperdb/wallpaper',
  id: 'wallpaper.published-1',
  type: 'wallpaper.published',
  data: {
    wallpaperId: 'wallpaper-1',
    contributorId: 'contributor-1',
    assetId: 'asset-1',
    firstSourceId: 'source-0',
    initialAnalysisSourceId: 'source-1',
  },
});
const colors = buildCloudEvent({
  source: 'https://wallpaperdb/color-extractor',
  id: 'wallpaper.colors.extracted-1',
  type: 'wallpaper.colors.extracted',
  data: {
    schemaVersion: 2,
    assetId: 'asset-1',
    sourceId: 'source-1',
    provenance: measured.provenance,
    measurements: measured.descriptor,
  },
});

describe('Asset color events', drivingAdapterUnitTests, () => {
  it('translates a published Wallpaper into the Source whose colors represent it', async () => {
    const events = gatewayDsl.projection.eventDelivery();

    const decision = await events.deliver(published.type, published);

    events.expectCompleted(decision);
    expect(events.projectedChanges).toEqual([
      {
        _tag: 'WallpaperPublished',
        wallpaperId: 'wallpaper-1',
        version: 1,
        profileId: 'contributor-1',
        assetId: 'asset-1',
        sourceId: 'source-1',
        occurrence: { source: published.source, id: published.id, occurredAt: DEFAULT_TIMESTAMP },
      },
    ]);
  });

  it('translates Asset colors with their Source identity and provenance', async () => {
    const events = gatewayDsl.projection.eventDelivery();

    const decision = await events.deliver(colors.type, colors);

    events.expectCompleted(decision);
    expect(events.projectedChanges).toEqual([
      {
        ...measured,
        occurrence: { source: colors.source, id: colors.id, occurredAt: DEFAULT_TIMESTAMP },
      },
    ]);
  });

  it('carries the version that each owner gave its facts', async () => {
    const events = gatewayDsl.projection.eventDelivery();

    await events.deliver(published.type, { ...published, data: { ...published.data, version: 3 } });
    await events.deliver(colors.type, { ...colors, data: { ...colors.data, revision: 4 } });

    expect(events.projectedChanges[0]).toMatchObject({ _tag: 'WallpaperPublished', version: 3 });
    expect(events.projectedChanges[1]).toMatchObject({ _tag: 'AssetColorsMeasured', revision: 4 });
  });

  it.each([
    [
      'a publication without its analysis Source',
      published,
      { initialAnalysisSourceId: undefined },
    ],
    ['a publication with an unknown fact', published, { storageKey: 'private/key' }],
    ['colors without a Source', colors, { sourceId: undefined }],
    ['colors that also claim an uploaded original', colors, { wallpaperId: 'wallpaper-1' }],
  ])('rejects %s before projection', async (_name, event, data) => {
    const events = gatewayDsl.projection.eventDelivery();

    const decision = await events.deliver(event.type, {
      ...event,
      data: { ...event.data, ...data },
    });

    events.expectInvalid(decision);
    events.expectNoChanges();
  });
});
