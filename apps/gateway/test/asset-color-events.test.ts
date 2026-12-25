import { Effect } from 'effect';
import { describe, expect, it } from 'vitest';
import { deliverProjection } from '../src/adapters/events/index.js';
import { ProjectCatalogue, type ProjectionChange } from '../src/capabilities/projection/index.js';
import { measuredAsset } from './helpers/colors.js';
import { drivingAdapterUnitTests } from './helpers/tags.js';

const time = '2026-01-01T00:00:00.000Z';
const measured = measuredAsset('asset-1', 'source-1', time);
const envelope = (source: string, type: string, data: object) => ({
  specversion: '1.0',
  source: `https://wallpaperdb/${source}`,
  id: `${type}-1`,
  type,
  time,
  datacontenttype: 'application/json',
  data,
});
const published = envelope('wallpaper', 'wallpaper.published', {
  wallpaperId: 'wallpaper-1',
  contributorId: 'contributor-1',
  assetId: 'asset-1',
  firstSourceId: 'source-0',
  initialAnalysisSourceId: 'source-1',
});
const colors = envelope('color-extractor', 'wallpaper.colors.extracted', {
  schemaVersion: 2,
  assetId: 'asset-1',
  sourceId: 'source-1',
  provenance: measured.provenance,
  measurements: measured.descriptor,
});

async function deliver(event: { type: string }) {
  const changes: ProjectionChange[] = [];
  const outcome = await Effect.runPromise(
    deliverProjection({
      subject: event.type,
      payload: new TextEncoder().encode(JSON.stringify(event)),
      attempt: 1,
    }).pipe(
      Effect.provideService(ProjectCatalogue, {
        record: (change) =>
          Effect.sync(() => {
            changes.push(change);
            return { _tag: 'Completed' as const };
          }),
      })
    )
  );
  return { outcome, changes };
}

describe('Asset color events', drivingAdapterUnitTests, () => {
  it('translates a published Wallpaper into the Source whose colors represent it', async () => {
    expect(await deliver(published)).toEqual({
      outcome: { _tag: 'Completed' },
      changes: [
        {
          _tag: 'WallpaperPublished',
          wallpaperId: 'wallpaper-1',
          version: 1,
          profileId: 'contributor-1',
          assetId: 'asset-1',
          sourceId: 'source-1',
          occurrence: { source: published.source, id: published.id, occurredAt: time },
        },
      ],
    });
  });

  it('translates Asset colors with their Source identity and provenance', async () => {
    expect(await deliver(colors)).toEqual({
      outcome: { _tag: 'Completed' },
      changes: [
        { ...measured, occurrence: { source: colors.source, id: colors.id, occurredAt: time } },
      ],
    });
  });

  it('carries the version that each owner gave its facts', async () => {
    const [publication] = (
      await deliver({ ...published, data: { ...published.data, version: 3 } } as typeof published)
    ).changes;
    expect(publication).toMatchObject({ _tag: 'WallpaperPublished', version: 3 });
    const [measurement] = (
      await deliver({ ...colors, data: { ...colors.data, revision: 4 } } as typeof colors)
    ).changes;
    expect(measurement).toMatchObject({ _tag: 'AssetColorsMeasured', revision: 4 });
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
    expect(await deliver({ ...event, data: { ...event.data, ...data } } as typeof event)).toEqual({
      outcome: { _tag: 'Invalid' },
      changes: [],
    });
  });
});
