import { describe, expect, it } from 'vitest';
import { AliasScope, createAliasScope, MAX_HANDLE_LENGTH } from './dsl/domain/aliases.js';
import { buildProfile } from './dsl/domain/catalogue.js';
import { searchScopedProfiles } from './dsl/drivers/scoped-profile-search.js';
import { gatewayDsl } from './dsl/index.js';
import { functionalDetailTests } from './tags.js';

const VALID_HANDLE_PATTERN = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;
const VALID_INDEX_PATTERN = /^[a-z][a-z0-9_-]*$/;

describe('AliasScope', functionalDetailTests, () => {
  it('maps logical names deterministically within a scope and disjointly across scopes', () => {
    const first = createAliasScope();
    const second = createAliasScope();

    expect(first.prefix).not.toBe(second.prefix);
    expect(first.id('kept')).toBe(first.id('kept'));
    expect(first.wallpaper('kept')).toBe(first.wallpaper('kept'));
    expect(first.profile('owner')).toBe(first.profile('owner'));
    expect(first.handle('artist')).toBe(first.handle('artist'));
    expect(first.asset('kept')).toBe(first.asset('kept'));
    expect(first.source('kept')).toBe(first.source('kept'));
    expect(first.event('published')).toBe(first.event('published'));
    expect(first.index('wallpapers')).toBe(first.index('wallpapers'));

    expect(first.id('kept')).not.toBe(second.id('kept'));
    expect(first.wallpaper('kept')).not.toBe(second.wallpaper('kept'));
    expect(first.profile('owner')).not.toBe(second.profile('owner'));
    expect(first.handle('artist')).not.toBe(second.handle('artist'));
    expect(first.asset('kept')).not.toBe(second.asset('kept'));
    expect(first.source('kept')).not.toBe(second.source('kept'));
    expect(first.event('published')).not.toBe(second.event('published'));
    expect(first.index('wallpapers')).not.toBe(second.index('wallpapers'));
  });

  it('preserves exact lexicographic and code-unit ordering across logical names', () => {
    const ids = createAliasScope();
    const ordered = ['01', '02', '10', 'B-upper', 'a', 'a-2', 'b', 'tie-a', 'tie-z'];

    expect(ordered.map((name) => ids.id(name))).toEqual(
      [...ordered.map((name) => ids.id(name))].sort()
    );
    expect(ordered.map((name) => ids.wallpaper(name))).toEqual(
      [...ordered.map((name) => ids.wallpaper(name))].sort()
    );
    expect(ordered.map((name) => ids.profile(name))).toEqual(
      [...ordered.map((name) => ids.profile(name))].sort()
    );
    expect(ordered.map((name) => ids.asset(name))).toEqual(
      [...ordered.map((name) => ids.asset(name))].sort()
    );
    expect(ordered.map((name) => ids.source(name))).toEqual(
      [...ordered.map((name) => ids.source(name))].sort()
    );
    expect(ordered.map((name) => ids.event(name))).toEqual(
      [...ordered.map((name) => ids.event(name))].sort()
    );
    expect(ids.profile('B-profile') < ids.profile('a-profile')).toBe(true);
  });

  it('emits domain-valid prefixes for wallpapers, profiles, and assets', () => {
    const ids = createAliasScope();
    expect(ids.wallpaper('kept').startsWith('wlpr_')).toBe(true);
    expect(ids.profile('owner').startsWith('prof_')).toBe(true);
    expect(ids.asset('kept').startsWith('asset_')).toBe(true);
    expect(ids.source('kept').startsWith('source_')).toBe(true);

    expect(ids.unaliasWallpaper(ids.wallpaper('kept'))).toBe('kept');
    expect(ids.unaliasProfile(ids.profile('owner-kept'))).toBe('owner-kept');
    expect(ids.unaliasAsset(ids.asset('kept'))).toBe('kept');
    expect(ids.unaliasSource(ids.source('kept'))).toBe('kept');
  });

  it('emits valid profile handles that preserve prefix relationships and handle constraints', () => {
    const ids = createAliasScope();
    const cases = ['artist', 'aurora', 'aurora-ridge', '1st-artist', 'a'.repeat(MAX_HANDLE_LENGTH)];

    for (const input of cases) {
      const handle = ids.handle(input);
      expect(handle).toMatch(VALID_HANDLE_PATTERN);
      expect(handle.length).toBeLessThanOrEqual(MAX_HANDLE_LENGTH);
    }

    expect(ids.handle('aurora-ridge').startsWith(ids.handle('aurora'))).toBe(true);
    expect(ids.handle('a') < ids.handle('b')).toBe(true);
    expect(ids.handle('constellation-01') < ids.handle('constellation-02')).toBe(true);
  });

  it.each([
    '',
    '---',
    '  My_Handle--1! ',
    'Café Artist',
    'UPPERCASE',
    'artist_1',
    '@artist',
    '-artist',
    'artist-',
    'artist--1',
    'a'.repeat(MAX_HANDLE_LENGTH + 1),
  ])('rejects the logical handle %j instead of rewriting it', (invalid) => {
    expect(() => createAliasScope().handle(invalid)).toThrow('Invalid logical handle');
  });

  it('looks up a query that is too long for a handle without mistaking it for one', () => {
    const ids = createAliasScope();
    const tooLong = 'a'.repeat(MAX_HANDLE_LENGTH + 1);

    expect(ids.handleQuery(tooLong)).toBe(`${ids.prefix}-${tooLong}`);
  });

  it('compacts oversized handles within the maximum handle length and restores the logical handle on unalias', () => {
    const ids = createAliasScope();
    const longA = `${'very-long-handle-segment-'.repeat(2)}alpha-handle`;
    const longB = `${'very-long-handle-segment-'.repeat(2)}bravo-handle`;

    expect(longA.length).toBe(62);
    const handleA = ids.handle(longA);
    const handleB = ids.handle(longB);

    expect(handleA).toMatch(VALID_HANDLE_PATTERN);
    expect(handleB).toMatch(VALID_HANDLE_PATTERN);
    expect(handleA.length).toBeLessThanOrEqual(MAX_HANDLE_LENGTH);
    expect(handleB.length).toBeLessThanOrEqual(MAX_HANDLE_LENGTH);
    expect(handleA).not.toBe(handleB);
    expect(ids.handle(longA)).toBe(handleA);
    expect(ids.unaliasHandle(handleA)).toBe(longA);
    expect(ids.unaliasHandle(handleB)).toBe(longB);
    expect(ids.unaliasHandle(ids.handleQuery(longA.toUpperCase()))).toBe(longA.toUpperCase());
  });

  it('preserves uppercase and mixed-case lookup intent in handleQuery without slugifying invalid syntax', () => {
    const ids = createAliasScope();

    expect(ids.handleQuery('artist')).toBe(ids.handle('artist'));
    expect(ids.handleQuery('ARTIST')).toBe(ids.handle('artist').toUpperCase());
    expect(ids.handleQuery('Former-Artist')).toBe(`${ids.prefix}-Former-Artist`);
    expect(ids.handleQuery('Former-Artist').toLowerCase()).toBe(ids.handle('former-artist'));
    expect(ids.unaliasHandle(ids.handleQuery('ARTIST'))).toBe('ARTIST');

    const canonical = ids.handle('artist-1');
    for (const malformed of ['artist_1', ' artist-1 ', '@artist-1', 'artist--1']) {
      expect(ids.handleQuery(malformed).toLowerCase()).not.toBe(canonical);
    }
  });

  it('leaves handle queries that already name the scope, and empty ones, as they are', () => {
    const ids = createAliasScope();

    for (const query of [ids.handle('artist'), ids.token('needle').toUpperCase(), '']) {
      expect(ids.handleQuery(query)).toBe(query);
    }
  });

  it('emits valid lowercase OpenSearch index names and single-word search tokens', () => {
    const ids = createAliasScope();

    expect(ids.index('ISO-Dates|Strict')).toMatch(VALID_INDEX_PATTERN);
    expect(ids.token()).toBe(ids.prefix);
    expect(ids.token('Case-Match')).toBe(`${ids.prefix}casematch`);
    expect(ids.token('Case-Match')).toMatch(/^[a-z0-9]+$/);
  });

  it('rejects empty or invalid inputs loudly', () => {
    const ids = createAliasScope();

    expect(() => new AliasScope('BAD-PREFIX')).toThrow();
    expect(() => ids.id('')).toThrow();
    expect(() => ids.wallpaper('')).toThrow();
    expect(() => ids.profile('')).toThrow();
    expect(() => ids.index('!!!')).toThrow();
    expect(() => ids.token('---')).toThrow();
  });

  it('leaves identifiers from outside the scope untouched when unaliasing', () => {
    const first = createAliasScope();
    const second = createAliasScope();
    const foreign = second.wallpaper('kept');

    expect(first.unaliasWallpaper(foreign)).toBe(foreign);
    expect(first.unaliasAsset(second.asset('kept'))).toBe(second.asset('kept'));
    expect(first.unaliasSource(second.source('kept'))).toBe(second.source('kept'));
  });

  it('leaves an identifier of another kind untouched, so a mixed-up field stays visible', () => {
    const ids = createAliasScope();

    expect(ids.unaliasWallpaper(ids.asset('kept'))).toBe(ids.asset('kept'));
    expect(ids.unaliasProfile(ids.handle('artist'))).toBe(ids.handle('artist'));
    expect(ids.unaliasAsset(ids.source('kept'))).toBe(ids.source('kept'));
    expect(ids.unaliasSource(ids.asset('kept'))).toBe(ids.asset('kept'));
  });
});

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

  it('fails a scoped search when the catalogue cursor stops advancing', async () => {
    let searches = 0;
    const stalledCatalogue: Parameters<typeof searchScopedProfiles>[0] = async () => {
      searches += 1;
      if (searches > 6) throw new Error('the scan kept asking for the same page');
      return {
        _tag: 'Ok',
        value: {
          _tag: 'Found',
          value: {
            profiles: [],
            pageInfo: {
              hasNextPage: true,
              hasPreviousPage: false,
              startCursor: null,
              endCursor: 'stalled',
            },
          },
        },
      };
    };

    await expect(
      searchScopedProfiles(stalledCatalogue, createAliasScope(), { query: 'aurora' })
    ).rejects.toThrow('did not advance');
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
