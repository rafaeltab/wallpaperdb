import { describe, expect, it } from 'vitest';
import { profileCollection } from '../src/adapters/backfill-sources/index.js';
import { drivenAdapterUnitTests } from './helpers/tags.js';

const { toChange } = profileCollection('http://user.example.test');
const snapshot = {
  id: 'user_ada',
  displayName: 'Ada',
  handle: 'ada',
  claimGeneration: 7,
  aliases: [
    {
      handle: 'countess',
      claimGeneration: 3,
      createdAt: '2040-01-10T00:00:00.000Z',
      expiresAt: null,
    },
  ],
  biographyMarkdown: 'Hello',
  pictureAssetId: null,
  version: 4,
  createdAt: '2039-01-01T00:00:00.000Z',
  updatedAt: '2040-01-20T00:00:00.000Z',
};

describe('Profile backfill translation', drivenAdapterUnitTests, () => {
  it('publishes the Profile as User currently holds it', () => {
    expect(toChange({ id: 'user_ada', revision: 4, snapshot })).toEqual({
      _tag: 'ProfilePublished',
      profile: snapshot,
      occurrence: {
        source: 'https://wallpaperdb/user',
        id: 'backfill:user_ada:4',
        occurredAt: '2040-01-20T00:00:00.000Z',
      },
    });
  });

  it.each([
    ['an incomplete snapshot', { id: 'user_ada', revision: 4, snapshot: { id: 'user_ada' } }],
    ['the snapshot of another Profile', { id: 'user_bob', revision: 4, snapshot }],
    ['the snapshot of another version', { id: 'user_ada', revision: 5, snapshot }],
  ])('refuses %s', (_case, entity) => {
    expect(toChange(entity)).toBeUndefined();
  });
});
