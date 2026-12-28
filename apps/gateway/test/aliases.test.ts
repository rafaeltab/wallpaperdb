import { describe, expect, it } from 'vitest';
import type { Profile } from '../src/capabilities/catalogue/index.js';
import { createAliasScope } from './dsl/domain/aliases.js';
import { buildProfile } from './dsl/domain/catalogue.js';
import { searchScopedProfiles } from './dsl/drivers/scoped-profile-search.js';
import { gatewayDsl } from './dsl/index.js';
import { functionalDetailTests } from './tags.js';

type SearchPhysicalProfiles = Parameters<typeof searchScopedProfiles>[0];

function foundPage(
  profiles: Profile[] = [],
  nextCursor?: string
): Awaited<ReturnType<SearchPhysicalProfiles>> {
  return {
    _tag: 'Ok',
    value: {
      _tag: 'Found',
      value: {
        profiles,
        pageInfo: {
          hasNextPage: nextCursor !== undefined,
          hasPreviousPage: false,
          startCursor: null,
          endCursor: nextCursor ?? null,
        },
      },
    },
  };
}

describe('AliasedCatalogueDriver', functionalDetailTests, () => {
  it('round-trips omitted profileId on publishDeliverableWallpaper through browseWallpapers', async () => {
    const raw = await gatewayDsl.catalogue.inProcess();
    const dsl = raw.scoped();

    await dsl.publishDeliverableWallpaper('kept');
    const wallpaper = await dsl.expectWallpaperVisible('kept');

    await dsl.expectVisibleWallpapers(['kept'], { profileId: wallpaper.profileId, first: 10 });
  });

  it('names an omitted asset and source alike with and without a scope', async () => {
    const raw = await gatewayDsl.catalogue.inProcess();

    for (const dsl of [raw, raw.scoped()]) {
      await dsl.publishDeliverableWallpaper('kept', { profileId: 'owner' });
      await dsl.measureColors('asset-kept', 'source-kept');

      await dsl.expectWallpaperVisible('kept', { asset: { id: 'asset-kept' } });
      await dsl.expectVisibleWallpapers(['kept'], {
        profileId: 'owner',
        color: { targets: [{ color: '#ff0000' }] },
      });
    }
  });

  it('does not resolve invalid handle syntax into a canonical handle on getProfileByHandle', async () => {
    const raw = await gatewayDsl.catalogue.inProcess();
    const dsl = raw.scoped();

    await dsl.publishProfile(buildProfile('artist', 'artist-1'));

    await dsl.expectHandleResolvesTo('ARTIST-1', {
      canonicalHandle: 'artist-1',
      profileId: 'artist',
    });
    for (const malformed of ['artist_1', ' artist-1 ', '@artist-1', 'artist--1']) {
      await dsl.expectHandleUnknown(malformed);
    }
  });

  it('preserves @/whitespace normalization, trailing hyphens, and over-length validation on searchProfiles', async () => {
    const raw = await gatewayDsl.catalogue.inProcess();
    const dsl = raw.scoped();

    await dsl.publishProfile(buildProfile('alpha', 'hdr-alpha'));
    await dsl.publishProfile(buildProfile('other', 'hdrother'));

    await dsl.expectProfileSearchContains(
      { query: ` @${dsl.aliases.handle('hdr-alpha').toUpperCase()} `, first: 10 },
      'alpha'
    );
    await dsl.expectProfileSearchContains({ query: ' @HDR-ALPHA ', first: 10 }, 'alpha');

    const hyphenScoped = dsl.expectFoundProfiles(
      await dsl.searchProfiles({ query: 'hdr-', first: 10 })
    );
    expect(hyphenScoped.profiles.map((profile) => profile.id)).toEqual(['alpha']);

    dsl.expectInvalidSearch(await dsl.searchProfiles({ query: 'a'.repeat(101), first: 10 }));
    dsl.expectInvalidSearch(await dsl.searchProfiles({ query: '   ', first: 10 }));
    dsl.expectInvalidSearch(await dsl.searchProfiles({ query: '@', first: 10 }));
  });

  it('supports both handle-prefix and display-name profile searches without cross-scope leaks', async () => {
    const raw = await gatewayDsl.catalogue.inProcess();
    const first = raw.scoped();
    const second = raw.scoped();

    await first.publishProfile(
      buildProfile('artist', 'artist', {
        displayName: 'Aurora Artist',
        aliases: [{ handle: 'former-name', claimGeneration: 1 }],
      })
    );
    await second.publishProfile(
      buildProfile('other', 'other', {
        displayName: 'Aurora Artist',
      })
    );

    const byDisplayName = first.expectFoundProfiles(
      await first.searchProfiles({ query: 'Aurora', first: 10 })
    );
    expect(byDisplayName.profiles.map((profile) => profile.id)).toEqual(['artist']);

    const byFullDisplayName = first.expectFoundProfiles(
      await first.searchProfiles({ query: 'Aurora Artist', first: 10 })
    );
    expect(byFullDisplayName.profiles.map((profile) => profile.id)).toEqual(['artist']);

    const byHandlePrefix = first.expectFoundProfiles(
      await first.searchProfiles({ query: 'art', first: 10 })
    );
    expect(byHandlePrefix.profiles.map((profile) => profile.id)).toEqual(['artist']);

    const byAliasPrefix = first.expectFoundProfiles(
      await first.searchProfiles({ query: 'former', first: 10 })
    );
    expect(byAliasPrefix.profiles.map((profile) => profile.id)).toEqual(['artist']);

    const secondByDisplayName = second.expectFoundProfiles(
      await second.searchProfiles({ query: 'Aurora', first: 10 })
    );
    expect(secondByDisplayName.profiles.map((profile) => profile.id)).toEqual(['other']);
  });

  it('refills display-name pages across foreign-scope profiles and preserves cursor pagination', async () => {
    const raw = await gatewayDsl.catalogue.inProcess();
    const foreignBefore = raw.scoped();
    const ours = raw.scoped();
    const foreignAfter = raw.scoped();

    await foreignBefore.publishProfile(
      buildProfile('f1', 'foreign-one', { displayName: 'Aurora Artist' })
    );
    await foreignBefore.publishProfile(
      buildProfile('f2', 'foreign-two', { displayName: 'Aurora Artist' })
    );
    await ours.publishProfile(buildProfile('first', 'ours-one', { displayName: 'Aurora Artist' }));
    await ours.publishProfile(buildProfile('second', 'ours-two', { displayName: 'Aurora Artist' }));
    await foreignAfter.publishProfile(
      buildProfile('f3', 'foreign-three', { displayName: 'Aurora Artist' })
    );

    const firstPage = ours.expectFoundProfiles(
      await ours.searchProfiles({ query: 'Aurora', first: 1 })
    );
    expect(firstPage.profiles.map((profile) => profile.id)).toEqual(['first']);
    expect(firstPage.pageInfo.hasPreviousPage).toBe(false);
    expect(firstPage.pageInfo.hasNextPage).toBe(true);
    expect(firstPage.pageInfo.endCursor).toEqual(expect.any(String));

    const secondPage = ours.expectFoundProfiles(
      await ours.searchProfiles({
        query: 'Aurora',
        first: 1,
        after: firstPage.pageInfo.endCursor ?? undefined,
      })
    );
    expect(secondPage.profiles.map((profile) => profile.id)).toEqual(['second']);
    expect(secondPage.pageInfo.hasPreviousPage).toBe(true);
    expect(secondPage.pageInfo.hasNextPage).toBe(false);
    expect(secondPage.pageInfo.endCursor).toEqual(expect.any(String));

    const exhausted = ours.expectFoundProfiles(
      await ours.searchProfiles({
        query: 'Aurora',
        first: 1,
        after: secondPage.pageInfo.endCursor ?? undefined,
      })
    );
    expect(exhausted.profiles).toEqual([]);
    expect(exhausted.pageInfo.hasNextPage).toBe(false);
    expect(exhausted.pageInfo.startCursor).toBeNull();
    expect(exhausted.pageInfo.endCursor).toBeNull();
  });

  it('pages queries that already name the scope with the catalogue cursors', async () => {
    const raw = await gatewayDsl.catalogue.inProcess();
    const dsl = raw.scoped();
    const token = dsl.aliases.token('casematch');

    await dsl.publishProfile(buildProfile('a-profile', 'lower', { displayName: token }));
    await dsl.publishProfile(buildProfile('B-profile', 'upper', { displayName: token }));

    const firstPage = dsl.expectFoundProfiles(await dsl.searchProfiles({ query: token, first: 1 }));
    const secondPage = dsl.expectFoundProfiles(
      await dsl.searchProfiles({
        query: token,
        first: 1,
        after: firstPage.pageInfo.endCursor ?? undefined,
      })
    );

    expect(secondPage.profiles.map((profile) => profile.id)).toEqual(['a-profile']);
    expect(raw.driver.profileSelections.at(-1)).toMatchObject({
      query: token,
      searchAfter: [expect.any(Number), dsl.aliases.profile('B-profile')],
    });
  });

  it('keeps a foreign profile that names the scope out of its search', async () => {
    const raw = await gatewayDsl.catalogue.inProcess();
    const foreign = raw.scoped();
    const dsl = raw.scoped();
    const token = dsl.aliases.token('shared');

    await foreign.publishProfile(buildProfile('intruder', 'intruder', { displayName: token }));
    await dsl.publishProfile(buildProfile('ours', 'ours', { displayName: token }));

    const page = dsl.expectFoundProfiles(await dsl.searchProfiles({ query: token }));

    expect(page.profiles.map((profile) => profile.id)).toEqual(['ours']);
  });

  it.each([
    { repeats: 'the same page', cursors: ['stalled'] },
    { repeats: 'an earlier page', cursors: ['page-a', 'page-b'] },
  ])('fails a scoped search when the catalogue cursor returns to $repeats', async ({ cursors }) => {
    let searches = 0;
    const cyclingCatalogue: SearchPhysicalProfiles = async ({ after }) => {
      searches += 1;
      if (searches > 6) throw new Error('the scan kept asking for the same pages');
      const position = after === undefined ? -1 : cursors.indexOf(after);
      // A new Profile on every page leaves the cursor as the only sign of the cycle.
      return foundPage(
        [buildProfile(`page-${searches}`)],
        cursors[(position + 1) % cursors.length]
      );
    };

    await expect(
      searchScopedProfiles(cyclingCatalogue, createAliasScope(), { query: 'aurora' })
    ).rejects.toThrow('did not advance');
  });

  it('fails a scoped search when the catalogue repeats a page under fresh cursors', async () => {
    const raw = await gatewayDsl.catalogue.inProcess();
    const dsl = raw.scoped();
    raw.driver.setProfileSearchResult(
      Array.from({ length: 51 }, (_, index) => ({
        profile: buildProfile(`prof_foreign_${index}`),
        cursor: [1, `prof_foreign_${index}`],
      }))
    );

    await expect(dsl.searchProfiles({ query: 'Aurora Artist' })).rejects.toThrow('did not advance');
  });

  it('fails a scoped search when the catalogue accepts a cursor the scope did not issue', async () => {
    const lenientCatalogue: SearchPhysicalProfiles = async () => foundPage();

    await expect(
      searchScopedProfiles(lenientCatalogue, createAliasScope(), {
        query: 'aurora',
        after: 'foreign',
      })
    ).rejects.toThrow('accepted cursor foreign, which this scope did not issue');
  });

  it('fails a scoped search when a page reports hasNextPage without an endCursor', async () => {
    const missingCursorCatalogue: SearchPhysicalProfiles = async ({ after }) =>
      after === undefined
        ? {
            _tag: 'Ok',
            value: {
              _tag: 'Found',
              value: {
                profiles: [buildProfile('first')],
                pageInfo: {
                  hasNextPage: true,
                  hasPreviousPage: false,
                  startCursor: null,
                  endCursor: null,
                },
              },
            },
          }
        : foundPage();

    await expect(
      searchScopedProfiles(missingCursorCatalogue, createAliasScope(), { query: 'aurora' })
    ).rejects.toThrow('hasNextPage without an endCursor');
  });

  it.each([
    { outcome: { _tag: 'InvalidCursor' as const } },
    { outcome: { _tag: 'InvalidSearch' as const, reason: 'bad' } },
  ])(
    'fails a scoped search when a continuation page returns $outcome._tag',
    async ({ outcome }) => {
      const failingContinuation: SearchPhysicalProfiles = async ({ after }) =>
        after === undefined
          ? foundPage([buildProfile('first')], 'page-2')
          : { _tag: 'Ok', value: outcome };

      await expect(
        searchScopedProfiles(failingContinuation, createAliasScope(), { query: 'aurora' })
      ).rejects.toThrow(outcome._tag);
    }
  );

  it('forwards an upper-case handle-shaped query without folding its case first', async () => {
    const aliases = createAliasScope();
    const seen: string[] = [];
    const spy: SearchPhysicalProfiles = async ({ query }) => {
      seen.push(query);
      return foundPage();
    };

    await searchScopedProfiles(spy, aliases, { query: ' @DISCOVER ' });

    expect(seen).toContain(` @${aliases.handleQuery('DISCOVER')} `);
    expect(seen.some((query) => query.includes('discover'))).toBe(false);
  });

  it('collects owned Profiles across multiple Found continuation pages and ignores initial prefixed InvalidSearch', async () => {
    const aliases = createAliasScope();
    const firstOwned = buildProfile(aliases.profile('first'), aliases.handle('first'));
    const secondOwned = buildProfile(aliases.profile('second'), aliases.handle('second'));
    const longQuery = 'a'.repeat(100);
    const search: SearchPhysicalProfiles = async ({ query, after }) => {
      if (query.startsWith(`${aliases.prefix}-`)) {
        return { _tag: 'Ok', value: { _tag: 'InvalidSearch', reason: 'too long' } };
      }
      if (after === undefined) return foundPage([firstOwned], 'page-2');
      if (after === 'page-2') return foundPage([secondOwned]);
      return { _tag: 'Ok', value: { _tag: 'InvalidCursor' } };
    };

    const result = await searchScopedProfiles(search, aliases, { query: longQuery });

    expect(result).toMatchObject({
      _tag: 'Ok',
      value: { _tag: 'Found', value: { profiles: [firstOwned, secondOwned] } },
    });
  });

  it('filters foreign Wallpapers before applying first in browseWallpapersWithProfiles', async () => {
    const raw = await gatewayDsl.catalogue.inProcess();
    const foreign = raw.scoped();
    const ours = raw.scoped();

    await foreign.publishProfile(buildProfile('other', 'other', { displayName: 'Foreign' }));
    await foreign.publishDeliverableWallpaper('foreign-1', { profileId: 'other' });
    await foreign.publishDeliverableWallpaper('foreign-2', { profileId: 'other' });
    await ours.publishProfile(buildProfile('artist', 'artist', { displayName: 'Ours' }));
    await ours.publishDeliverableWallpaper('ours-1', { profileId: 'artist' });
    await ours.publishDeliverableWallpaper('ours-2', { profileId: 'artist' });

    const limited = ours.expectValue(await ours.browseWallpapersWithProfiles({ first: 1 }));

    expect(limited).toMatchObject([
      { wallpaperId: 'ours-1', profileId: 'artist', profile: { id: 'artist' } },
    ]);
  });

  it('rejects a cursor that the scope issued for a different query', async () => {
    const raw = await gatewayDsl.catalogue.inProcess();
    const dsl = raw.scoped();
    await dsl.publishProfile(buildProfile('first', 'first', { displayName: 'Aurora Artist' }));
    const page = dsl.expectFoundProfiles(await dsl.searchProfiles({ query: 'Aurora' }));

    dsl.expectInvalidCursor(
      await dsl.searchProfiles({ query: 'Artist', after: page.pageInfo.endCursor ?? undefined })
    );
  });

  it('round-trips a 60-64 character logical handle through publish, lookup, and search', async () => {
    const raw = await gatewayDsl.catalogue.inProcess();
    const dsl = raw.scoped();
    const longHandle = `artist-${'long-handle-'.repeat(4)}tail-01`;
    expect(longHandle.length).toBe(62);

    await dsl.publishProfile(buildProfile('long', longHandle, { displayName: 'Long Handle' }));

    await dsl.expectProfileVisible('long', { id: 'long', handle: longHandle });
    await dsl.expectHandleResolvesTo(longHandle, {
      canonicalHandle: longHandle,
      isAlias: false,
      profileId: 'long',
    });
    await dsl.expectHandleResolvesTo(longHandle.toUpperCase(), {
      requestedHandle: longHandle.toUpperCase(),
      canonicalHandle: longHandle,
      isAlias: false,
      profileId: 'long',
    });
    await dsl.expectProfileSearchContains({ query: longHandle, first: 10 }, 'long');
  });

  it('preserves both handle-prefix and display-name matches when a query overlaps both', async () => {
    const raw = await gatewayDsl.catalogue.inProcess();
    const foreign = raw.scoped();
    const dsl = raw.scoped();

    await foreign.publishProfile(buildProfile('foreign', 'museum', { displayName: 'Art Museum' }));
    await dsl.publishProfile(buildProfile('artist', 'artist', { displayName: 'Painter' }));
    await dsl.publishProfile(buildProfile('gallery', 'gallery', { displayName: 'Art Gallery' }));

    const combined = dsl.expectFoundProfiles(await dsl.searchProfiles({ query: 'art', first: 10 }));
    expect(combined.profiles.map((profile) => profile.id)).toEqual(['artist', 'gallery']);
    expect(combined.pageInfo.hasNextPage).toBe(false);

    const page1 = dsl.expectFoundProfiles(await dsl.searchProfiles({ query: 'art', first: 1 }));
    expect(page1.profiles.map((profile) => profile.id)).toEqual(['artist']);
    expect(page1.pageInfo.hasNextPage).toBe(true);

    const page2 = dsl.expectFoundProfiles(
      await dsl.searchProfiles({
        query: 'art',
        first: 1,
        after: page1.pageInfo.endCursor ?? undefined,
      })
    );
    expect(page2.profiles.map((profile) => profile.id)).toEqual(['gallery']);
    expect(page2.pageInfo.hasNextPage).toBe(false);
    expect(page2.pageInfo.hasPreviousPage).toBe(true);

    dsl.expectInvalidCursor(
      await dsl.searchProfiles({ query: 'art', first: 1, after: 'tampered' })
    );
  });
});
