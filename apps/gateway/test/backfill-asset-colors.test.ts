import { describe, expect, it } from 'vitest';
import { assetColorsCollection } from '../src/adapters/backfill-sources/index.js';
import { measuredAsset } from './helpers/colors.js';
import { drivenAdapterUnitTests } from './helpers/tags.js';

const { toChange } = assetColorsCollection('http://color-extractor.example.test');
const { descriptor, provenance } = measuredAsset('asset_1', 'source_1');
const snapshot = {
  schemaVersion: 2,
  assetId: 'asset_1',
  sourceId: 'source_1',
  revision: 4,
  provenance,
  measurements: descriptor,
  measuredAt: '2040-01-20T00:00:00.000Z',
};

describe('Color backfill translation', drivenAdapterUnitTests, () => {
  it('measures the Asset as Color Extractor currently holds it', () => {
    expect(toChange({ id: 'asset_1', revision: 4, snapshot })).toEqual({
      _tag: 'AssetColorsMeasured',
      assetId: 'asset_1',
      sourceId: 'source_1',
      revision: 4,
      descriptor,
      provenance,
      occurrence: {
        source: 'https://wallpaperdb/color-extractor',
        id: 'backfill:asset_1:4',
        occurredAt: '2040-01-20T00:00:00.000Z',
      },
    });
  });

  it.each([
    ['an incomplete snapshot', { id: 'asset_1', revision: 4, snapshot: { assetId: 'asset_1' } }],
    ['the snapshot of another Asset', { id: 'asset_2', revision: 4, snapshot }],
    ['the snapshot of another revision', { id: 'asset_1', revision: 5, snapshot }],
  ])('refuses %s', (_case, entity) => {
    expect(toChange(entity)).toBeUndefined();
  });
});
