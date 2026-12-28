import { it as effectIt } from '@effect/vitest';
import { Effect } from 'effect';
import { TestClock } from 'effect/testing';
import { describe, expect, it } from 'vitest';
import { buildProfile, buildWallpaper } from './dsl/domain/catalogue.js';
import { gatewayDsl } from './dsl/index.js';
import { capabilityTests } from './tags.js';

describe('Catalogue capability', capabilityTests, () => {
  it('returns an empty default page', async () => {
    const catalogue = await gatewayDsl.catalogue.inProcess();

    const page = catalogue.expectFoundWallpapers(await catalogue.browseWallpapers());

    expect(page).toEqual({
      wallpapers: [],
      pageInfo: {
        hasNextPage: false,
        hasPreviousPage: false,
        startCursor: null,
        endCursor: null,
      },
    });
    expect(catalogue.driver.wallpaperSelections).toEqual([{ size: 11, sortOrder: 'asc' }]);
  });

  it('selects an extra result and signs only displayed forward page boundaries', async () => {
    const catalogue = await gatewayDsl.catalogue.inProcess();
    catalogue.driver.setWallpaperSearchResult(
      ['a', 'b', 'c'].map((id) => ({ wallpaper: buildWallpaper(id), cursor: [id] })),
      3
    );

    const page = catalogue.expectFoundWallpapers(
      await catalogue.browseWallpapers({ first: 2, profileId: 'profile_one' })
    );

    expect(page).toEqual({
      wallpapers: [buildWallpaper('a'), buildWallpaper('b')],
      pageInfo: {
        hasNextPage: true,
        hasPreviousPage: false,
        startCursor: expect.any(String),
        endCursor: expect.any(String),
      },
    });
    expect(catalogue.driver.wallpaperSelections).toEqual([
      { size: 3, sortOrder: 'asc', profileId: 'profile_one' },
    ]);
    expect(catalogue.driver.cursors.values.size).toBe(2);
    expect(await catalogue.driver.decodeCursor(page.pageInfo.startCursor ?? '')).toEqual({
      _tag: 'Decoded',
      values: ['a'],
    });
    expect(await catalogue.driver.decodeCursor(page.pageInfo.endCursor ?? '')).toEqual({
      _tag: 'Decoded',
      values: ['b'],
    });
  });

  it('does not claim a following page when the lookahead result is missing', async () => {
    const catalogue = await gatewayDsl.catalogue.inProcess();
    catalogue.driver.setWallpaperSearchResult(
      ['a', 'b'].map((id) => ({ wallpaper: buildWallpaper(id), cursor: [id] })),
      2
    );

    const page = catalogue.expectFoundWallpapers(await catalogue.browseWallpapers({ first: 2 }));

    expect(page).toMatchObject({
      wallpapers: [buildWallpaper('a'), buildWallpaper('b')],
      pageInfo: { hasNextPage: false, hasPreviousPage: false },
    });
  });

  it('resumes a forward page at the signed position', async () => {
    const catalogue = await gatewayDsl.catalogue.inProcess();
    const after = await catalogue.driver.encodeCursor(['a']);

    const page = catalogue.expectFoundWallpapers(
      await catalogue.browseWallpapers({ first: 2, after })
    );

    expect(catalogue.driver.wallpaperSelections[0]).toMatchObject({
      searchAfter: ['a'],
      sortOrder: 'asc',
    });
    expect(page.pageInfo.hasPreviousPage).toBe(true);
  });

  it('reverses backward results and preserves cursors and page flags', async () => {
    const catalogue = await gatewayDsl.catalogue.inProcess();
    const before = await catalogue.driver.encodeCursor(['d']);
    catalogue.driver.setWallpaperSearchResult(
      ['c', 'b', 'a'].map((id) => ({ wallpaper: buildWallpaper(id), cursor: [id] })),
      4
    );

    const page = catalogue.expectFoundWallpapers(
      await catalogue.browseWallpapers({ last: 2, before })
    );

    expect(page).toEqual({
      wallpapers: [buildWallpaper('b'), buildWallpaper('c')],
      pageInfo: {
        hasNextPage: true,
        hasPreviousPage: true,
        startCursor: expect.any(String),
        endCursor: expect.any(String),
      },
    });
    expect(catalogue.driver.wallpaperSelections[0]).toMatchObject({
      searchAfter: ['d'],
      sortOrder: 'desc',
      size: 3,
    });
    expect(await catalogue.driver.decodeCursor(page.pageInfo.startCursor ?? '')).toEqual({
      _tag: 'Decoded',
      values: ['b'],
    });
    expect(await catalogue.driver.decodeCursor(page.pageInfo.endCursor ?? '')).toEqual({
      _tag: 'Decoded',
      values: ['c'],
    });
  });

  it('preserves the legacy last-without-before behavior', async () => {
    const catalogue = await gatewayDsl.catalogue.inProcess();

    await catalogue.browseWallpapers({ last: 2 });

    expect(catalogue.driver.wallpaperSelections[0]).toMatchObject({ size: 3, sortOrder: 'asc' });
  });

  it('uses the signed before position when the wallpaper after parameter is empty', async () => {
    const catalogue = await gatewayDsl.catalogue.inProcess();
    const before = await catalogue.driver.encodeCursor(['d']);

    catalogue.expectFoundWallpapers(
      await catalogue.browseWallpapers({ last: 2, after: '', before })
    );

    expect(catalogue.driver.wallpaperSelections).toEqual([
      { size: 3, sortOrder: 'desc', searchAfter: ['d'] },
    ]);
  });

  it('does not claim a following page when a backward search is empty', async () => {
    const catalogue = await gatewayDsl.catalogue.inProcess();
    const before = await catalogue.driver.encodeCursor(['a']);

    const page = catalogue.expectFoundWallpapers(
      await catalogue.browseWallpapers({ last: 2, before })
    );

    expect(page.pageInfo).toMatchObject({ hasNextPage: false, hasPreviousPage: false });
  });

  it('rejects invalid cursors before reading the catalogue', async () => {
    const catalogue = await gatewayDsl.catalogue.inProcess();

    catalogue.expectInvalidCursor(await catalogue.browseWallpapers({ after: 'tampered' }));

    expect(catalogue.driver.wallpaperSelections).toEqual([]);
  });

  it('rejects a Profile discovery cursor when paging wallpapers', async () => {
    const catalogue = await gatewayDsl.catalogue.inProcess();
    catalogue.driver.setProfileSearchResult([
      { profile: buildProfile('artist'), cursor: [6, 'artist'] },
    ]);
    const profiles = catalogue.expectFoundProfiles(
      await catalogue.searchProfiles({ query: 'artist' })
    );

    catalogue.expectInvalidCursor(
      await catalogue.browseWallpapers({ after: profiles.pageInfo.endCursor ?? '' })
    );
    expect(catalogue.driver.wallpaperSelections).toEqual([]);
  });

  it.each([
    { values: [0.8, 'wallpaper'], color: undefined },
    { values: ['wallpaper'], color: { targets: [{ color: '#FF0000' }] } },
    { values: ['0.8', 'wallpaper'], color: { targets: [{ color: '#FF0000' }] } },
    { values: [0.8, ''], color: { targets: [{ color: '#FF0000' }] } },
    { values: ['', 'extra'], color: undefined },
  ])(
    'rejects cursor values incompatible with the wallpaper sort: %j',
    async ({ values, color }) => {
      const catalogue = await gatewayDsl.catalogue.inProcess();
      const cursor = await catalogue.driver.encodeCursor(values);

      for (const pagination of [{ after: cursor }, { last: 2, before: cursor }]) {
        catalogue.expectInvalidCursor(await catalogue.browseWallpapers({ ...pagination, color }));
      }
      expect(catalogue.driver.wallpaperSelections).toEqual([]);
    }
  );

  it('preserves score and wallpaper ID when paging by color in either direction', async () => {
    const catalogue = await gatewayDsl.catalogue.inProcess();
    const cursor = await catalogue.driver.encodeCursor([0.8, 'wallpaper']);
    const color = { targets: [{ color: '#FF0000' }] };

    catalogue.expectFoundWallpapers(await catalogue.browseWallpapers({ color, after: cursor }));
    catalogue.expectFoundWallpapers(
      await catalogue.browseWallpapers({ color, last: 2, before: cursor })
    );

    expect(catalogue.driver.wallpaperSelections).toMatchObject([
      { searchAfter: [0.8, 'wallpaper'], sortOrder: 'desc' },
      { searchAfter: [0.8, 'wallpaper'], sortOrder: 'asc' },
    ]);
  });

  it.each([
    { first: 101, after: 'tampered' },
    { last: 101, before: 'tampered' },
    { first: 50_000, after: 'tampered' },
    { last: 50_000, before: 'tampered' },
  ])('rejects oversized pagination %j before cursor and catalogue access', async (query) => {
    const catalogue = await gatewayDsl.catalogue.inProcess();

    catalogue.expectInvalidSearch(
      await catalogue.browseWallpapers(query),
      'Page size must be an integer between 1 and 100'
    );
    expect(catalogue.driver.wallpaperSelections).toEqual([]);
  });

  it.each(['first', 'last'] as const)(
    'accepts a maximum %s page with one lookahead result',
    async (direction) => {
      const catalogue = await gatewayDsl.catalogue.inProcess();
      const cursor = await catalogue.driver.encodeCursor(['boundary']);
      const query =
        direction === 'first' ? { first: 100, after: cursor } : { last: 100, before: cursor };

      catalogue.expectFoundWallpapers(await catalogue.browseWallpapers(query));

      expect(catalogue.driver.wallpaperSelections).toEqual([
        { size: 101, sortOrder: direction === 'first' ? 'asc' : 'desc', searchAfter: ['boundary'] },
      ]);
    }
  );

  it('preserves first precedence when both page sizes are valid', async () => {
    const catalogue = await gatewayDsl.catalogue.inProcess();

    catalogue.expectFoundWallpapers(await catalogue.browseWallpapers({ first: 2, last: 100 }));

    expect(catalogue.driver.wallpaperSelections).toEqual([{ size: 3, sortOrder: 'asc' }]);
  });

  it('rejects an oversized last even when first selects a smaller page', async () => {
    const catalogue = await gatewayDsl.catalogue.inProcess();

    catalogue.expectInvalidSearch(await catalogue.browseWallpapers({ first: 2, last: 101 }));
    expect(catalogue.driver.wallpaperSelections).toEqual([]);
  });

  it('propagates typed catalogue unavailability', async () => {
    const catalogue = await gatewayDsl.catalogue.inProcess();
    catalogue.driver.simulateOutage();

    catalogue.expectUnavailable(await catalogue.browseWallpapers());
    catalogue.expectUnavailable(await catalogue.getWallpaper('wlpr_a'));
    catalogue.expectUnavailable(await catalogue.getProfile('p'));
    catalogue.expectUnavailable(await catalogue.getProfileByHandle('h'));
    catalogue.expectUnavailable(await catalogue.getProfiles(['p']));
  });

  it('reads wallpapers and missing public records', async () => {
    const catalogue = await gatewayDsl.catalogue.inProcess();
    catalogue.driver.storeWallpaper(buildWallpaper('wlpr_a'));

    await catalogue.expectWallpaperVisible('wlpr_a', buildWallpaper('wlpr_a'), { exact: true });
    await catalogue.expectWallpaperAbsent('wlpr_missing');
    await catalogue.expectProfileAbsent('p');
    await catalogue.expectHandleUnknown('h');
    expect(catalogue.expectValue(await catalogue.getProfiles(['p', 'p']))).toEqual([null, null]);
  });

  it.each([0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY])(
    'rejects invalid page size %s without reading',
    async (first) => {
      const catalogue = await gatewayDsl.catalogue.inProcess();

      catalogue.expectInvalidSearch(await catalogue.browseWallpapers({ first }));
      expect(catalogue.driver.wallpaperSelections).toEqual([]);
    }
  );

  it('normalizes Handles and forwards single and batch Profile reads', async () => {
    const catalogue = await gatewayDsl.catalogue.inProcess();
    const artist = buildProfile('p1', 'artist', { biographyMarkdown: 'Bio', version: 2 });
    const second = buildProfile('p2', 'second', { displayName: 'Second Artist' });
    catalogue.driver.storeProfile(artist);
    catalogue.driver.storeProfile(second);

    await catalogue.expectProfileVisible('p1', artist, { exact: true });
    await catalogue.expectHandleResolvesTo(
      'ARTIST',
      {
        profile: artist,
        requestedHandle: 'ARTIST',
        isAlias: false,
        canonicalHandle: 'artist',
      },
      { exact: true }
    );
    expect(catalogue.expectValue(await catalogue.getProfiles(['p1', 'missing', 'p2']))).toEqual([
      artist,
      null,
      second,
    ]);
    expect(catalogue.expectValue(await catalogue.getProfiles([]))).toEqual([]);
  });

  it('returns a backward boundary page without claiming earlier results', async () => {
    const catalogue = await gatewayDsl.catalogue.inProcess();
    const before = await catalogue.driver.encodeCursor(['b']);
    catalogue.driver.setWallpaperSearchResult(
      [{ wallpaper: buildWallpaper('a'), cursor: ['a'] }],
      2
    );

    const page = catalogue.expectFoundWallpapers(
      await catalogue.browseWallpapers({ last: 2, before })
    );

    expect(page.pageInfo).toMatchObject({ hasNextPage: true, hasPreviousPage: false });
  });
});

describe('Profile discovery capability', capabilityTests, () => {
  it('returns the canonical Profile and original requested alias spelling', async () => {
    const catalogue = await gatewayDsl.catalogue.inProcess();
    const current = buildProfile('p', 'current', {
      aliases: [{ handle: 'former', claimGeneration: 1 }],
    });
    catalogue.driver.storeProfile(current);

    await catalogue.expectHandleResolvesTo(
      'FoRmEr',
      {
        profile: current,
        requestedHandle: 'FoRmEr',
        isAlias: true,
        canonicalHandle: 'current',
      },
      { exact: true }
    );
  });

  it('normalizes displayed Handles and signs only displayed page boundaries', async () => {
    const catalogue = await gatewayDsl.catalogue.inProcess();
    catalogue.driver.setProfileSearchResult(
      ['a', 'b', 'c'].map((id) => ({ profile: buildProfile(id), cursor: [6, id] }))
    );

    const page = catalogue.expectFoundProfiles(
      await catalogue.searchProfiles({ query: ' @AURORA ', first: 2 })
    );

    expect(catalogue.driver.profileSelections).toEqual([{ query: 'aurora', size: 3 }]);
    expect(page).toEqual({
      profiles: [buildProfile('a'), buildProfile('b')],
      pageInfo: {
        hasNextPage: true,
        hasPreviousPage: false,
        startCursor: expect.any(String),
        endCursor: expect.any(String),
      },
    });
    expect(catalogue.driver.cursors.values.size).toBe(2);
    expect(await catalogue.driver.decodeCursor(page.pageInfo.endCursor ?? '')).toEqual({
      _tag: 'Decoded',
      values: ['profiles', 'aurora', 6, 'b'],
    });

    catalogue.driver.setProfileSearchResult([]);
    const nextPage = catalogue.expectFoundProfiles(
      await catalogue.searchProfiles({
        query: 'aurora',
        after: page.pageInfo.endCursor ?? '',
      })
    );
    expect(nextPage).toEqual({
      profiles: [],
      pageInfo: {
        hasNextPage: false,
        hasPreviousPage: true,
        startCursor: null,
        endCursor: null,
      },
    });
    expect(catalogue.driver.profileSelections[1]).toEqual({
      query: 'aurora',
      size: 11,
      searchAfter: [6, 'b'],
    });
  });

  it('does not claim a following Profile page when the lookahead result is missing', async () => {
    const catalogue = await gatewayDsl.catalogue.inProcess();
    catalogue.driver.setProfileSearchResult(
      ['a', 'b'].map((id) => ({ profile: buildProfile(id), cursor: [6, id] }))
    );

    const page = catalogue.expectFoundProfiles(
      await catalogue.searchProfiles({ query: 'aurora', first: 2 })
    );

    expect(page).toMatchObject({
      profiles: [buildProfile('a'), buildProfile('b')],
      pageInfo: { hasNextPage: false, hasPreviousPage: false },
    });
  });

  it.each([
    { query: '@ Aurora', normalized: 'aurora' },
    { query: 'art@home', normalized: 'art@home' },
  ])('removes only a leading @ and its padding from $query', async ({ query, normalized }) => {
    const catalogue = await gatewayDsl.catalogue.inProcess();

    catalogue.expectFoundProfiles(await catalogue.searchProfiles({ query }));

    expect(catalogue.driver.profileSelections).toMatchObject([{ query: normalized }]);
  });

  it.each([undefined, 1, 50])(
    'bounds Profile pages with one lookahead result: %s',
    async (first) => {
      const catalogue = await gatewayDsl.catalogue.inProcess();

      catalogue.expectFoundProfiles(await catalogue.searchProfiles({ query: 'a', first }));

      expect(catalogue.driver.profileSelections).toEqual([{ query: 'a', size: (first ?? 10) + 1 }]);
    }
  );

  it.each(['', '   ', '@', ' @ ', 'a'.repeat(101), '😀'.repeat(101)])(
    'rejects an invalid search before reading: %s',
    async (query) => {
      const catalogue = await gatewayDsl.catalogue.inProcess();

      catalogue.expectInvalidSearch(
        await catalogue.searchProfiles({ query }),
        'Profile search query must contain 1 to 100 characters'
      );
      expect(catalogue.driver.profileSelections).toEqual([]);
    }
  );

  it('counts Unicode code points when accepting a maximum-length query', async () => {
    const catalogue = await gatewayDsl.catalogue.inProcess();
    const query = '😀'.repeat(100);

    catalogue.expectFoundProfiles(await catalogue.searchProfiles({ query }));

    expect(catalogue.driver.profileSelections).toEqual([{ query, size: 11 }]);
  });

  it.each([0, -1, 1.5, 51, Number.NaN, Number.POSITIVE_INFINITY])(
    'rejects an unsupported Profile page size: %s',
    async (first) => {
      const catalogue = await gatewayDsl.catalogue.inProcess();

      catalogue.expectInvalidSearch(
        await catalogue.searchProfiles({ query: 'a', first, after: 'tampered' }),
        'Profile search first must be between 1 and 50'
      );
      expect(catalogue.driver.profileSelections).toEqual([]);
    }
  );

  it.each([
    ['user_a'],
    ['wallpapers', 'aurora', 6, 'a'],
    ['profiles', 'other', 6, 'a'],
    ['profiles', 'aurora', '6', 'a'],
    ['profiles', 'aurora', 0, 'a'],
    ['profiles', 'aurora', 7, 'a'],
    ['profiles', 'aurora', 1.5, 'a'],
    ['profiles', 'aurora', 6, ''],
    ['profiles', 'aurora', 6, 'a', 'extra'],
  ])('rejects a signed cursor outside the Profile query scope: %j', async (...values) => {
    const catalogue = await gatewayDsl.catalogue.inProcess();
    const after = await catalogue.driver.encodeCursor(values);

    catalogue.expectInvalidCursor(await catalogue.searchProfiles({ query: 'aurora', after }));
    expect(catalogue.driver.profileSelections).toEqual([]);
  });

  it.each(['', 'tampered', 'x'.repeat(2049)])(
    'rejects malformed or oversized cursor input: %s',
    async (after) => {
      const catalogue = await gatewayDsl.catalogue.inProcess();

      catalogue.expectInvalidCursor(await catalogue.searchProfiles({ query: 'aurora', after }));
      expect(catalogue.driver.profileSelections).toEqual([]);
    }
  );

  effectIt.effect('rejects an expired Profile search cursor before reading', () =>
    Effect.gen(function* () {
      const catalogue = yield* gatewayDsl.catalogue.inProcessEffect();
      const after = yield* catalogue.driver.cursors.encode(['profiles', 'aurora', 6, 'a']);
      yield* TestClock.adjust('61 seconds');

      const outcome = yield* catalogue.driver.catalogue.searchProfiles({ query: 'aurora', after });

      expect(outcome).toEqual({ _tag: 'InvalidCursor' });
      expect(catalogue.driver.profileSelections).toEqual([]);
    })
  );

  it('propagates discovery unavailability as the declared technical failure', async () => {
    const catalogue = await gatewayDsl.catalogue.inProcess();
    catalogue.driver.simulateOutage();

    catalogue.expectUnavailable(await catalogue.searchProfiles({ query: 'a' }));
  });
});
