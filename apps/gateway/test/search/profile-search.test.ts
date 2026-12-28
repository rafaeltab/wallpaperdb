import { it as effectIt } from '@effect/vitest';
import { DateTime, Effect } from 'effect';
import { TestClock } from 'effect/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Profile, ProfileSearchSelection } from '../../src/capabilities/catalogue/index.js';
import { buildProfile } from '../dsl/domain/catalogue.js';
import {
  buildAssetCapabilitiesAnnounced,
  buildProfilePublished,
  buildWallpaperPublished,
} from '../dsl/domain/events.js';
import { gatewayDsl } from '../dsl/index.js';
import { drivenAdapterIntegrationTests } from '../tags.js';

describe('OpenSearch Profile discovery port contract', drivenAdapterIntegrationTests, () => {
  const store = gatewayDsl.openSearch.live();
  beforeAll(() => store.connect(), gatewayDsl.openSearch.setupTimeout);
  afterAll(() => store.disconnect());

  async function publish(overrides: Partial<Profile> & Pick<Profile, 'id' | 'handle'>) {
    const profile = buildProfile(overrides.id, overrides.handle, {
      displayName: 'Contributor',
      aliases: [],
      ...overrides,
    });
    await store.record(buildProfilePublished(profile));
    return profile;
  }

  const search = (query: string, selection: Partial<ProfileSearchSelection> = {}) =>
    store.searchProfiles({ query, size: 50, ...selection });

  it('ranks current Handles, active aliases and Display names in strict non-additive tiers', async () => {
    const ids = store.aliases();
    const term = ids.handle('aurora');
    await publish({ id: ids.profile('rank-7'), handle: term, displayName: term });
    await publish({ id: ids.profile('rank-6'), handle: ids.handle('aurora-ridge') });
    await publish({
      id: ids.profile('rank-5'),
      handle: ids.handle('renamed-exact'),
      displayName: `${term} ${term} ${term}`,
      aliases: [
        { handle: term, claimGeneration: 2 },
        { handle: ids.handle('aurora-one'), claimGeneration: 3 },
        { handle: ids.handle('aurora-two'), claimGeneration: 4 },
        { handle: ids.handle('aurora-three'), claimGeneration: 5 },
      ],
    });
    await publish({
      id: ids.profile('rank-4'),
      handle: ids.handle('renamed-prefix'),
      displayName: term,
      aliases: [{ handle: ids.handle('aurora-hill'), claimGeneration: 2 }],
    });
    await publish({
      id: ids.profile('rank-3'),
      handle: ids.handle('phrase-artist'),
      displayName: `The ${term} Artist`,
    });
    await publish({
      id: ids.profile('rank-2'),
      handle: ids.handle('prefix-artist'),
      displayName: `${term}l Painter`,
    });
    await publish({
      id: ids.profile('rank-1'),
      handle: ids.handle('fuzzy-artist'),
      displayName: ids.handle('aurorra'),
    });

    const result = await search(term);
    expect(
      result.entries.map(({ profile, cursor }) => ({
        id: ids.unaliasProfile(profile.id),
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
    const ids = store.aliases();
    const needle = ids.handle('constellation');
    for (const suffix of ['05', '01', '04', '02', '03']) {
      await publish({
        id: ids.profile(`constellation-${suffix}`),
        handle: ids.handle(`constellation-${suffix}`),
      });
    }
    const first = await store.expectFoundProfileIds(
      needle,
      [ids.profile('constellation-01'), ids.profile('constellation-02')],
      { size: 2 }
    );

    await publish({
      id: ids.profile('constellation-name'),
      handle: ids.handle('sky-painter'),
      displayName: `${needle} Painter`,
    });
    const second = await store.expectFoundProfileIds(
      needle,
      [ids.profile('constellation-03'), ids.profile('constellation-04')],
      { size: 2, searchAfter: first.entries.at(-1)?.cursor }
    );

    const third = await store.expectFoundProfileIds(
      needle,
      [ids.profile('constellation-05'), ids.profile('constellation-name')],
      { size: 2, searchAfter: second.entries.at(-1)?.cursor }
    );
    await store.expectFoundProfileIds(needle, [], {
      size: 2,
      searchAfter: third.entries.at(-1)?.cursor,
    });
  });

  effectIt.effect('expires only the matching alias at its exact deadline', () =>
    Effect.gen(function* () {
      const ids = store.aliases();
      const expiresAt = '2030-01-01T00:00:00.000Z';
      const query = ids.handle('expiry');
      const retained = ids.profile('retained');
      const scheduled = ids.profile('scheduled');
      yield* Effect.promise(() =>
        publish({
          id: retained,
          handle: ids.handle('retained-owner'),
          aliases: [{ handle: ids.handle('expiry-retained'), claimGeneration: 2 }],
        })
      );
      yield* Effect.promise(() =>
        publish({
          id: scheduled,
          handle: ids.handle('scheduled-owner'),
          aliases: [
            { handle: query, claimGeneration: 2, expiresAt },
            { handle: ids.handle('unrelated'), claimGeneration: 3 },
          ],
        })
      );

      yield* TestClock.setTime(DateTime.toEpochMillis(DateTime.makeUnsafe(expiresAt)) - 1);
      const before = yield* store.fixture.adapter.read.searchProfiles({ query, size: 10 });
      expect(before.entries.map(({ profile }) => profile.id)).toEqual([scheduled, retained]);

      yield* TestClock.adjust(1);
      const after = yield* store.fixture.adapter.read.searchProfiles({ query, size: 10 });
      expect(after.entries.map(({ profile }) => profile.id)).toEqual([retained]);
    })
  );

  it('keeps current Handle discovery ahead of newer alias claims while exact resolution honors claim generation', async () => {
    const ids = store.aliases();
    const shared = ids.handle('reclaimed');
    const current = await publish({
      id: ids.profile('old-current'),
      handle: shared,
      claimGeneration: 10,
    });
    const alias = await publish({
      id: ids.profile('new-alias'),
      handle: ids.handle('new-owner'),
      claimGeneration: 20,
      aliases: [{ handle: shared, claimGeneration: 11 }],
    });
    const stale = await publish({
      id: ids.profile('stale-alias'),
      handle: ids.handle('unrelated'),
      claimGeneration: 100,
      aliases: [
        { handle: shared, claimGeneration: 9 },
        { handle: ids.handle('unrelated-old'), claimGeneration: 99 },
      ],
    });
    expect((await search(shared)).entries.map(({ profile }) => profile)).toEqual([
      current,
      alias,
      stale,
    ]);
    await store.expectHandleResolvesTo(shared, alias);
  });

  it('returns canonical snapshots for active alias matches without searching Biography', async () => {
    const ids = store.aliases();
    const former = ids.handle('former');
    const bioNeedle = ids.token('biographyneedle');
    const snapshot = await publish({
      id: ids.profile('artist'),
      handle: ids.handle('canonical'),
      aliases: [{ handle: former, claimGeneration: 2 }],
      biographyMarkdown: bioNeedle,
    });
    expect((await search(former)).entries.map(({ profile }) => profile)).toEqual([snapshot]);
    await store.expectFoundProfileIds(bioNeedle, []);
    await store.expectFoundProfileIds(ids.handle('missing'), []);
  });

  it('continues filtering wallpapers by exact immutable Profile ID after a discovered Profile changes Handle', async () => {
    const ids = store.aliases();
    const initialHandle = ids.handle('skyartist');
    const nextHandle = ids.handle('eveningartist');
    const selected = await publish({
      id: ids.profile('selected'),
      handle: initialHandle,
      displayName: 'Blue Skies',
    });
    const other = await publish({
      id: ids.profile('other'),
      handle: ids.handle('other'),
      displayName: 'Blue Skies',
    });
    const selectedWallpaper = ids.wallpaper('selected');
    for (const [wallpaperId, profileId] of [
      [selectedWallpaper, selected.id],
      [ids.wallpaper('same-name'), other.id],
      [ids.wallpaper('prefix'), `${selected.id}-extra`],
    ]) {
      await store.recordAll([
        buildWallpaperPublished(wallpaperId, { profileId }),
        buildAssetCapabilitiesAnnounced(`asset-${wallpaperId}`, '1'),
      ]);
    }
    const selectedId = (await search(initialHandle.slice(0, -1))).entries[0].profile.id;
    await publish({ ...selected, handle: nextHandle, version: 2 });
    const wallpapers = await store.searchWallpapers({
      profileId: selectedId,
      size: 10,
      sortOrder: 'asc',
    });
    expect(
      wallpapers.entries.map(({ wallpaper }) => [wallpaper.wallpaperId, wallpaper.profileId])
    ).toEqual([[selectedWallpaper, selected.id]]);
    expect((await store.readProfile(selectedId))?.handle).toBe(nextHandle);
  });

  it('rejects malformed projected discovery results as a typed storage failure', async () => {
    const ids = store.aliases();
    const id = ids.profile('malformed');
    const handle = ids.handle('malformed');
    await store.indexDocument(store.options.profileIndex, id, { id, handle });
    await store.expectCatalogueUnavailable(
      store.fixture.adapter.read.searchProfiles({ query: handle, size: 10 })
    );
  });
});
