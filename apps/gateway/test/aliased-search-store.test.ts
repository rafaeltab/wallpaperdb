import { Effect } from 'effect';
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
import { functionalDetailTests } from './tags.js';

describe('Aliased search store', functionalDetailTests, () => {
  it('keeps two scopes with the same logical names apart in one store', async () => {
    const { store, projection } = (await gatewayDsl.catalogue.inProcess()).driver;
    const physical = { adapter: { read: store }, project: projection };
    const [first, second] = [createAliasScope(), createAliasScope()].map((aliases) =>
      aliasSearchStore(physical, aliases)
    );
    const published = buildWallpaperPublished('kept', { profileId: 'owner' });
    const profile = buildProfile('owner', 'owner', { pictureAssetId: 'picture' });
    for (const change of [
      published,
      buildAssetCapabilitiesAnnounced(published.assetId, '1'),
      buildProfilePublished(profile),
    ]) {
      await Effect.runPromise(first.project.record(change));
    }

    const selection = { profileId: 'owner', size: 10, sortOrder: 'asc' as const };
    const wallpaper = {
      wallpaperId: 'kept',
      profileId: 'owner',
      asset: { id: published.assetId },
    };
    const found = await Effect.runPromise(first.read.search(selection));
    expect(found.entries).toMatchObject([{ wallpaper }]);
    expect(await Effect.runPromise(first.read.wallpaper('kept'))).toMatchObject(wallpaper);
    expect(await Effect.runPromise(first.read.profileByHandle('OWNER'))).toEqual(profile);
    expect(await Effect.runPromise(first.read.profiles(['missing', 'owner']))).toEqual([
      null,
      profile,
    ]);

    expect((await Effect.runPromise(second.read.search(selection))).entries).toEqual([]);
    expect(await Effect.runPromise(second.read.wallpaper('kept'))).toBeNull();
    expect(await Effect.runPromise(second.read.profileByHandle('owner'))).toBeNull();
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
    const { read, project } = aliasSearchStore(
      { adapter: { read: store }, project: projection },
      aliases
    );
    const profile = buildProfile('painter', 'painter', {
      displayName: `${aliases.token('aurora')} Artist`,
    });
    await Effect.runPromise(project.record(buildProfilePublished(profile)));

    const found = await Effect.runPromise(
      read.searchProfiles({ query: profile.displayName, size: 10 })
    );
    expect(found.entries.map((entry) => entry.profile)).toEqual([profile]);
  });
});
