import { describe, expect, it } from 'vitest';
import { createAliasScope } from './dsl/domain/aliases.js';
import { buildProfile } from './dsl/domain/catalogue.js';
import {
  buildAssetCapabilitiesAnnounced,
  buildProfilePublished,
  buildWallpaperPublished,
} from './dsl/domain/events.js';
import { aliasSearchStore } from './dsl/drivers/aliased-search-store.js';
import { gatewayDsl } from './dsl/index.js';
import { ProjectedStoreClient } from './dsl/protocols/search-client.js';
import { functionalDetailTests } from './tags.js';

describe('Aliased search store', functionalDetailTests, () => {
  it('keeps two scopes with the same logical names apart in one store', async () => {
    const { store, projection } = (await gatewayDsl.catalogue.inProcess()).driver;
    const physical = { adapter: { read: store }, project: projection };
    const [firstAliases, secondAliases] = [createAliasScope(), createAliasScope()];
    const [first, second] = [firstAliases, secondAliases].map((aliases) => {
      const scoped = aliasSearchStore(physical, aliases);
      return new ProjectedStoreClient(() => scoped);
    });
    const published = buildWallpaperPublished('kept', { profileId: 'owner' });
    const profile = buildProfile('owner', 'owner', {
      pictureAssetId: 'picture',
      aliases: [{ handle: 'former', claimGeneration: 1 }],
    });
    for (const change of [
      published,
      buildAssetCapabilitiesAnnounced(published.assetId, '1'),
      buildProfilePublished(profile),
    ]) {
      await first.record(change);
    }

    const selection = { profileId: 'owner' };
    const wallpaper = {
      wallpaperId: 'kept',
      profileId: 'owner',
      asset: { id: published.assetId },
    };
    const found = await first.searchWallpapers(selection);
    expect(found.entries).toMatchObject([{ wallpaper }]);
    expect(await first.readWallpaper('kept')).toMatchObject(wallpaper);
    expect(await first.readProfileByHandle('owner')).toEqual(profile);
    // Only the Catalogue normalizes Handles, so the controlled store must miss one it did not.
    expect(await first.readProfileByHandle('OWNER')).toBeNull();
    expect(
      (await first.searchProfiles(firstAliases.handle('owner').toUpperCase())).entries
    ).toEqual([]);
    expect(
      (await first.searchProfiles(firstAliases.handle('former').toUpperCase())).entries
    ).toEqual([]);
    expect((await first.searchProfiles('owner')).entries.map((entry) => entry.profile)).toEqual([
      profile,
    ]);
    expect((await first.searchProfiles('former')).entries.map((entry) => entry.profile)).toEqual([
      profile,
    ]);
    expect(await first.readProfiles(['missing', 'owner'])).toEqual([null, profile]);

    expect((await second.searchWallpapers(selection)).entries).toEqual([]);
    expect(await second.readWallpaper('kept')).toBeNull();
    expect(await second.readProfileByHandle('owner')).toBeNull();
  });

  it('refuses a display-name query, which could only miss the scoped Profiles', async () => {
    const { store, projection } = (await gatewayDsl.catalogue.inProcess()).driver;
    const { read } = aliasSearchStore(
      { adapter: { read: store }, project: projection },
      createAliasScope()
    );

    expect(() => read.searchProfiles({ query: 'Aurora Artist', size: 10 })).toThrow(
      'only Handles are aliased'
    );
  });

  it('searches a display name that the test scoped itself', async () => {
    const { store, projection } = (await gatewayDsl.catalogue.inProcess()).driver;
    const aliases = createAliasScope();
    const scoped = aliasSearchStore({ adapter: { read: store }, project: projection }, aliases);
    const client = new ProjectedStoreClient(() => scoped);
    const profile = buildProfile('painter', 'painter', {
      displayName: `${aliases.token('aurora')} Artist`,
    });
    await client.record(buildProfilePublished(profile));

    const found = await client.searchProfiles(profile.displayName);
    expect(found.entries.map((entry) => entry.profile)).toEqual([profile]);
  });
});
