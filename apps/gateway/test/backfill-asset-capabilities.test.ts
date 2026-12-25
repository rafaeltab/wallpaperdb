import { describe, expect, it } from 'vitest';
import { assetCapabilitiesCollection } from '../src/adapters/backfill-sources/index.js';
import { nothing, originalOnly } from './helpers/capabilities.js';
import { drivenAdapterUnitTests } from './helpers/tags.js';

const { toChange } = assetCapabilitiesCollection('http://asset.example.test');
/** Beyond the safe integers of JavaScript, where a number would read as ...300. */
const revision = '900719925474099301';
const live = { assetId: 'asset_1', revision, terminal: false, ...originalOnly };
const announcedAt = '2040-01-20T00:00:00.000Z';

describe('Asset backfill translation', drivenAdapterUnitTests, () => {
  it.each([
    ['live', live],
    ['ended', { ...live, ...nothing, terminal: true }],
  ])('announces the snapshot of a %s Asset at its exact revision', (_case, capabilities) => {
    expect(toChange({ id: 'asset_1', revision, snapshot: { announcedAt, capabilities } })).toEqual({
      _tag: 'AssetCapabilitiesAnnounced',
      snapshot: capabilities,
      occurrence: {
        source: 'https://wallpaperdb/asset',
        id: 'backfill:asset_1:900719925474099301',
        occurredAt: announcedAt,
      },
    });
  });

  it.each([
    ['a snapshot without its time', { id: 'asset_1', revision, snapshot: { capabilities: live } }],
    [
      'the snapshot of another Asset',
      { id: 'asset_2', revision, snapshot: { announcedAt, capabilities: live } },
    ],
    [
      'the snapshot of another revision',
      {
        id: 'asset_1',
        revision: '900719925474099302',
        snapshot: { announcedAt, capabilities: live },
      },
    ],
  ])('refuses %s', (_case, entity) => {
    expect(toChange(entity)).toBeUndefined();
  });
});
