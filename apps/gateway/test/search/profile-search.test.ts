import { it as effectIt } from '@effect/vitest';
import { DateTime, Effect } from 'effect';
import { TestClock } from 'effect/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Profile } from '../../src/capabilities/catalogue/index.js';
import { buildProfile } from '../dsl/domain/catalogue.js';
import {
  buildAssetCapabilitiesAnnounced,
  buildProfilePublished,
  buildWallpaperPublished,
} from '../dsl/domain/events.js';
import { gatewayDsl } from '../dsl/index.js';
import type { AliasedOpenSearchDsl } from '../dsl/opensearch-dsl.js';
import { drivenAdapterIntegrationTests } from '../tags.js';

describe('OpenSearch Profile discovery port contract', drivenAdapterIntegrationTests, () => {
  const store = gatewayDsl.openSearch.live();
  beforeAll(() => store.connect(), gatewayDsl.openSearch.setupTimeout);
  afterAll(() => store.disconnect());

  async function publish(
    scope: AliasedOpenSearchDsl,
    overrides: Partial<Profile> & Pick<Profile, 'id' | 'handle'>
  ) {
    const profile = buildProfile(overrides.id, overrides.handle, {
      displayName: 'Contributor',
      aliases: [],
      ...overrides,
    });
    await scope.record(buildProfilePublished(profile));
    return profile;
  }

  it('ranks current Handles, active aliases and Display names in strict non-additive tiers', async () => {
    const scope = store.scoped();
    // Display names aren't aliased, so the test writes the scoped term into them.
    const term = scope.aliases.handle('aurora');
    await publish(scope, { id: 'rank-7', handle: 'aurora', displayName: term });
    await publish(scope, { id: 'rank-6', handle: 'aurora-ridge' });
    await publish(scope, {
      id: 'rank-5',
      handle: 'renamed-exact',
      displayName: `${term} ${term} ${term}`,
      aliases: [
        { handle: 'aurora', claimGeneration: 2 },
        { handle: 'aurora-one', claimGeneration: 3 },
        { handle: 'aurora-two', claimGeneration: 4 },
        { handle: 'aurora-three', claimGeneration: 5 },
      ],
    });
    await publish(scope, {
      id: 'rank-4',
      handle: 'renamed-prefix',
      displayName: term,
      aliases: [{ handle: 'aurora-hill', claimGeneration: 2 }],
    });
    await publish(scope, {
      id: 'rank-3',
      handle: 'phrase-artist',
      displayName: `The ${term} Artist`,
    });
    await publish(scope, {
      id: 'rank-2',
      handle: 'prefix-artist',
      displayName: `${term}l Painter`,
    });
    await publish(scope, {
      id: 'rank-1',
      handle: 'fuzzy-artist',
      displayName: scope.aliases.handle('aurorra'),
    });

    const result = await scope.searchProfiles('aurora');
    expect(
      result.entries.map(({ profile, cursor }) => ({
        id: profile.id,
        score: cursor[0],
      }))
    ).toEqual([
      { id: 'rank-7', score: 6 },
      { id: 'rank-6', score: 5 },
      { id: 'rank-5', score: 4 },
      { id: 'rank-4', score: 3 },
      { id: 'rank-2', score: 2 },
      { id: 'rank-3', score: 2 },
      { id: 'rank-1', score: 1 },
    ]);
  });

  it('paginates stable rank and immutable ID without repeats when index statistics change', async () => {
    const scope = store.scoped();
    const needle = 'constellation';
    for (const suffix of ['05', '01', '04', '02', '03']) {
      await publish(scope, {
        id: `constellation-${suffix}`,
        handle: `constellation-${suffix}`,
      });
    }
    const first = await scope.expectFoundProfileIds(
      needle,
      ['constellation-01', 'constellation-02'],
      { size: 2 }
    );

    await publish(scope, {
      id: 'constellation-name',
      handle: 'sky-painter',
      displayName: `${scope.aliases.handle(needle)} Painter`,
    });
    const second = await scope.expectFoundProfileIds(
      needle,
      ['constellation-03', 'constellation-04'],
      { size: 2, searchAfter: first.entries.at(-1)?.cursor }
    );

    const third = await scope.expectFoundProfileIds(
      needle,
      ['constellation-05', 'constellation-name'],
      { size: 2, searchAfter: second.entries.at(-1)?.cursor }
    );
    await scope.expectFoundProfileIds(needle, [], {
      size: 2,
      searchAfter: third.entries.at(-1)?.cursor,
    });
  });

  effectIt.effect('expires only the matching alias at its exact deadline', () =>
    Effect.gen(function* () {
      const scope = store.scoped();
      const expiresAt = '2030-01-01T00:00:00.000Z';
      const query = 'expiry';
      const retained = 'retained';
      const scheduled = 'scheduled';
      yield* Effect.promise(() =>
        publish(scope, {
          id: retained,
          handle: 'retained-owner',
          aliases: [{ handle: 'expiry-retained', claimGeneration: 2 }],
        })
      );
      yield* Effect.promise(() =>
        publish(scope, {
          id: scheduled,
          handle: 'scheduled-owner',
          aliases: [
            { handle: query, claimGeneration: 2, expiresAt },
            { handle: 'unrelated', claimGeneration: 3 },
          ],
        })
      );

      yield* TestClock.setTime(DateTime.toEpochMillis(DateTime.makeUnsafe(expiresAt)) - 1);
      const before = yield* scope.read.searchProfiles({ query, size: 10 });
      expect(before.entries.map(({ profile }) => profile.id)).toEqual([scheduled, retained]);

      yield* TestClock.adjust(1);
      const after = yield* scope.read.searchProfiles({ query, size: 10 });
      expect(after.entries.map(({ profile }) => profile.id)).toEqual([retained]);
    })
  );

  it('keeps current Handle discovery ahead of newer alias claims while exact resolution honors claim generation', async () => {
    const scope = store.scoped();
    const shared = 'reclaimed';
    const current = await publish(scope, {
      id: 'old-current',
      handle: shared,
      claimGeneration: 10,
    });
    const alias = await publish(scope, {
      id: 'new-alias',
      handle: 'new-owner',
      claimGeneration: 20,
      aliases: [{ handle: shared, claimGeneration: 11 }],
    });
    const stale = await publish(scope, {
      id: 'stale-alias',
      handle: 'unrelated',
      claimGeneration: 100,
      aliases: [
        { handle: shared, claimGeneration: 9 },
        { handle: 'unrelated-old', claimGeneration: 99 },
      ],
    });
    expect((await scope.searchProfiles(shared)).entries.map(({ profile }) => profile)).toEqual([
      current,
      alias,
      stale,
    ]);
    await scope.expectHandleResolvesTo(shared, alias);
  });

  it('returns canonical snapshots for active alias matches without searching Biography', async () => {
    const scope = store.scoped();
    const bioNeedle = scope.aliases.token('biographyneedle');
    const snapshot = await publish(scope, {
      id: 'artist',
      handle: 'canonical',
      aliases: [{ handle: 'former', claimGeneration: 2 }],
      biographyMarkdown: bioNeedle,
    });
    expect((await scope.searchProfiles('former')).entries.map(({ profile }) => profile)).toEqual([
      snapshot,
    ]);
    await scope.expectFoundProfileIds(bioNeedle, []);
    await scope.expectFoundProfileIds('missing', []);
  });

  it('continues filtering wallpapers by exact immutable Profile ID after a discovered Profile changes Handle', async () => {
    const scope = store.scoped();
    const initialHandle = 'skyartist';
    const nextHandle = 'eveningartist';
    const selected = await publish(scope, {
      id: 'selected',
      handle: initialHandle,
      displayName: 'Blue Skies',
    });
    const other = await publish(scope, {
      id: 'other',
      handle: 'other',
      displayName: 'Blue Skies',
    });
    const selectedWallpaper = 'selected';
    for (const [wallpaperId, profileId] of [
      [selectedWallpaper, selected.id],
      ['same-name', other.id],
      ['prefix', `${selected.id}-extra`],
    ]) {
      await scope.recordAll([
        buildWallpaperPublished(wallpaperId, { profileId }),
        buildAssetCapabilitiesAnnounced(`asset-${wallpaperId}`, '1'),
      ]);
    }
    const selectedId = (await scope.searchProfiles(initialHandle.slice(0, -1))).entries[0].profile
      .id;
    await publish(scope, { ...selected, handle: nextHandle, version: 2 });
    const wallpapers = await scope.searchWallpapers({
      profileId: selectedId,
      size: 10,
      sortOrder: 'asc',
    });
    expect(
      wallpapers.entries.map(({ wallpaper }) => [wallpaper.wallpaperId, wallpaper.profileId])
    ).toEqual([[selectedWallpaper, selected.id]]);
    expect((await scope.readProfile(selectedId))?.handle).toBe(nextHandle);
  });

  it('rejects malformed projected discovery results as a typed storage failure', async () => {
    const scope = store.scoped();
    const id = scope.aliases.profile('malformed');
    await store.indexDocument(store.options.profileIndex, id, {
      id,
      handle: scope.aliases.handle('malformed'),
    });
    await scope.expectCatalogueUnavailable(
      scope.read.searchProfiles({ query: 'malformed', size: 10 })
    );
  });
});
