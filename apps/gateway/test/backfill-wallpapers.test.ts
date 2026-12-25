import { describe, expect, it } from 'vitest';
import { wallpaperCollection } from '../src/adapters/backfill-sources/index.js';
import { drivenAdapterUnitTests } from './helpers/tags.js';

const { toChange } = wallpaperCollection('http://wallpaper.example.test');
const snapshot = {
  wallpaperId: 'wlp_1',
  contributorId: 'user_ada',
  assetId: 'asset_1',
  firstSourceId: 'source_first',
  initialAnalysisSourceId: 'source_analysed',
  version: 3,
  publishedAt: '2040-01-20T00:00:00.000Z',
};

describe('Wallpaper backfill translation', drivenAdapterUnitTests, () => {
  it('publishes the Wallpaper as Wallpaper currently holds it', () => {
    expect(toChange({ id: 'wlp_1', revision: 3, snapshot })).toEqual({
      _tag: 'WallpaperPublished',
      wallpaperId: 'wlp_1',
      version: 3,
      profileId: 'user_ada',
      assetId: 'asset_1',
      sourceId: 'source_analysed',
      occurrence: {
        source: 'https://wallpaperdb/wallpaper',
        id: 'backfill:wlp_1:3',
        occurredAt: '2040-01-20T00:00:00.000Z',
      },
    });
  });

  it.each([
    ['an incomplete snapshot', { id: 'wlp_1', revision: 1, snapshot: { wallpaperId: 'wlp_1' } }],
    ['the snapshot of another Wallpaper', { id: 'wlp_2', revision: 3, snapshot }],
    ['the snapshot of another version', { id: 'wlp_1', revision: 2, snapshot }],
  ])('refuses %s', (_case, entity) => {
    expect(toChange(entity)).toBeUndefined();
  });
});
