import { expect, it } from 'vitest';
import type { AliasedCatalogueDomainDsl, CatalogueDomainDsl } from '../catalogue-dsl.js';
import { qualifiedDelivery } from '../domain/assets.js';
import { buildProfile } from '../domain/catalogue.js';

export function catalogueDomainContract(
  acquire: () => Promise<CatalogueDomainDsl>,
  options: { readonly release?: (dsl: CatalogueDomainDsl) => Promise<void> } = {}
) {
  const withRawDsl = async (run: (dsl: CatalogueDomainDsl) => Promise<void>) => {
    const raw = await acquire();
    try {
      await run(raw);
    } finally {
      if (options.release) {
        await options.release(raw);
      } else {
        await raw.close();
      }
    }
  };

  const withDsl = (run: (dsl: AliasedCatalogueDomainDsl) => Promise<void>) =>
    withRawDsl((raw) => run(raw.scoped()));

  it('publishes a deliverable wallpaper and retrieves it by ID', async () => {
    await withDsl(async (dsl) => {
      await dsl.publishDeliverableWallpaper('kept', {
        profileId: 'owner',
        assetId: 'kept',
        delivery: qualifiedDelivery,
      });

      await dsl.expectWallpaperVisible('kept', {
        wallpaperId: 'kept',
        profileId: 'owner',
        asset: {
          id: 'kept',
          capabilities: [{ depth: { kind: 'single', bits: 8 } }, { depth: null }],
        },
      });
    });
  });

  it('browses contributor wallpapers across multiple pages', async () => {
    await withDsl(async (dsl) => {
      await dsl.publishDeliverableWallpaper('a', { profileId: 'owner' });
      await dsl.publishDeliverableWallpaper('b', { profileId: 'owner' });

      const firstPage = await dsl.expectVisibleWallpapers(['a'], { profileId: 'owner', first: 1 });
      expect(firstPage.pageInfo.hasNextPage).toBe(true);

      const secondPage = await dsl.expectVisibleWallpapers(['b'], {
        profileId: 'owner',
        first: 1,
        after: firstPage.pageInfo.endCursor ?? '',
      });
      expect(secondPage.pageInfo.hasNextPage).toBe(false);
    });
  });

  it('ranks color-measured wallpapers by how well they match the searched color', async () => {
    await withDsl(async (dsl) => {
      // The better match sorts last by ID, so ID order can't pass for a ranking.
      await dsl.publishDeliverableWallpaper('a-dark-red', { profileId: 'owner' });
      await dsl.publishDeliverableWallpaper('b-red', { profileId: 'owner' });
      await dsl.measureColors('asset-a-dark-red', 'source-a-dark-red', { name: 'dark-red' });
      await dsl.measureColors('asset-b-red', 'source-b-red', { name: 'red' });

      await dsl.expectVisibleWallpapers(['b-red', 'a-dark-red'], {
        profileId: 'owner',
        color: { targets: [{ color: '#ff0000' }] },
        first: 10,
      });
    });
  });

  it('excludes wallpapers whose color measurements belong to a different source', async () => {
    await withDsl(async (dsl) => {
      await dsl.publishDeliverableWallpaper('kept', {
        profileId: 'owner',
        assetId: 'kept',
        sourceId: 'expected',
      });
      await dsl.measureColors('kept', 'other', { name: 'red' });

      await dsl.expectVisibleWallpapers([], {
        profileId: 'owner',
        color: { targets: [{ color: '#ff0000' }] },
        first: 10,
      });
    });
  });

  it('paginates color-ranked wallpapers across multiple pages', async () => {
    await withDsl(async (dsl) => {
      await dsl.publishDeliverableWallpaper('a', { profileId: 'owner' });
      await dsl.publishDeliverableWallpaper('b', { profileId: 'owner' });
      await dsl.measureColors('asset-a', 'source-a', { name: 'red' });
      await dsl.measureColors('asset-b', 'source-b', { name: 'red' });

      const color = { targets: [{ color: '#ff0000' }] };
      const firstPage = await dsl.expectVisibleWallpapers(['a'], {
        profileId: 'owner',
        color,
        first: 1,
      });
      await dsl.expectVisibleWallpapers(['b'], {
        profileId: 'owner',
        color,
        first: 1,
        after: firstPage.pageInfo.endCursor ?? '',
      });
    });
  });

  it('paginates mixed-case Profile IDs in consistent code-unit order', async () => {
    await withDsl(async (dsl) => {
      const token = dsl.aliases.token('casematch');

      await dsl.publishProfile(buildProfile('a-profile', 'lower', { displayName: token }));
      await dsl.publishProfile(buildProfile('B-profile', 'upper', { displayName: token }));

      const firstPage = dsl.expectFoundProfiles(
        await dsl.searchProfiles({ query: token, first: 1 })
      );
      expect(firstPage.profiles.map((item) => item.id)).toEqual(['B-profile']);
      expect(firstPage.pageInfo.hasNextPage).toBe(true);

      const secondPage = dsl.expectFoundProfiles(
        await dsl.searchProfiles({
          query: token,
          first: 1,
          after: firstPage.pageInfo.endCursor ?? '',
        })
      );
      expect(secondPage.profiles.map((item) => item.id)).toEqual(['a-profile']);
      expect(secondPage.pageInfo.hasNextPage).toBe(false);
    });
  });

  it('removes a deleted wallpaper from direct lookup and browse results', async () => {
    await withDsl(async (dsl) => {
      await dsl.publishDeliverableWallpaper('deleted', { profileId: 'owner' });
      await dsl.expectWallpaperVisible('deleted');

      await dsl.deleteWallpaper('deleted');

      await dsl.expectWallpaperAbsent('deleted');
      await dsl.expectVisibleWallpapers([], { profileId: 'owner', first: 10 });
    });
  });

  it('publishes a Profile and retrieves it by ID and batch lookup', async () => {
    await withDsl(async (dsl) => {
      const profile = buildProfile('artist', 'artist', {
        displayName: 'Aurora Artist',
        biographyMarkdown: 'Bio text',
        claimGeneration: 2,
        version: 2,
      });

      await dsl.publishProfile(profile);

      await dsl.expectProfileVisible('artist', {
        id: 'artist',
        handle: 'artist',
        displayName: profile.displayName,
        biographyMarkdown: profile.biographyMarkdown,
        version: 2,
      });
      const batch = dsl.expectValue(await dsl.getProfiles(['artist', 'missing']));
      expect(batch[0]).toMatchObject({ id: 'artist' });
      expect(batch[1]).toBeNull();
    });
  });

  it('resolves each Wallpaper contributor Profile in order across a batch', async () => {
    await withDsl(async (dsl) => {
      await dsl.publishProfile(buildProfile('alpha', 'alpha', { displayName: 'Alpha' }));
      await dsl.publishProfile(buildProfile('beta', 'beta', { displayName: 'Beta' }));
      await dsl.publishProfile(buildProfile('gamma', 'gamma', { displayName: 'Gamma' }));
      await dsl.publishDeliverableWallpaper('a', { profileId: 'alpha' });
      await dsl.publishDeliverableWallpaper('b', { profileId: 'missing' });
      await dsl.publishDeliverableWallpaper('c', { profileId: 'beta' });
      await dsl.publishDeliverableWallpaper('d', { profileId: 'gamma' });

      const wallpapers = dsl.expectValue(await dsl.browseWallpapersWithProfiles());

      expect(
        wallpapers.map(({ wallpaperId, profile }) => ({
          wallpaperId,
          profile: profile && { id: profile.id, displayName: profile.displayName },
        }))
      ).toEqual([
        { wallpaperId: 'a', profile: { id: 'alpha', displayName: 'Alpha' } },
        { wallpaperId: 'b', profile: null },
        { wallpaperId: 'c', profile: { id: 'beta', displayName: 'Beta' } },
        { wallpaperId: 'd', profile: { id: 'gamma', displayName: 'Gamma' } },
      ]);
    });
  });

  it('resolves a Profile by canonical Handle and case-insensitive alias', async () => {
    await withDsl(async (dsl) => {
      const profile = buildProfile('artist', 'artist', {
        claimGeneration: 2,
        version: 2,
        aliases: [{ handle: 'former', claimGeneration: 1 }],
      });

      await dsl.publishProfile(profile);

      await dsl.expectHandleResolvesTo('ARTIST', {
        canonicalHandle: 'artist',
        isAlias: false,
        profileId: 'artist',
      });
      await dsl.expectHandleResolvesTo('FORMER', {
        canonicalHandle: 'artist',
        isAlias: true,
        profileId: 'artist',
      });
    });
  });

  it('discovers a published Profile through Profile search', async () => {
    await withDsl(async (dsl) => {
      const profile = buildProfile('artist', 'discover', { displayName: 'Aurora' });

      await dsl.publishProfile(profile);

      await dsl.expectProfileSearchContains({ query: 'discover', first: 10 }, 'artist');
      await dsl.expectProfileSearchContains({ query: 'DISCOVER', first: 10 }, 'artist');
    });
  });

  it('erases a Profile and hides it from ID, Handle, alias, and search reads', async () => {
    await withDsl(async (dsl) => {
      const profile = buildProfile('erased', 'erased', {
        displayName: 'Erased Artist',
        claimGeneration: 2,
        version: 2,
        aliases: [{ handle: 'old', claimGeneration: 1 }],
      });

      await dsl.publishProfile(profile);
      await dsl.expectProfileVisible('erased');

      await dsl.eraseProfile('erased', 3);

      await dsl.expectProfileAbsent('erased');
      await dsl.expectHandleUnknown('erased');
      await dsl.expectHandleUnknown('old');
      await dsl.expectProfileSearchExcludes({ query: 'erased', first: 10 }, 'erased');
    });
  });

  it('isolates concurrent aliased scopes sharing logical IDs and handles on the same backing store', async () => {
    await withRawDsl(async (raw) => {
      const first = raw.scoped();
      const second = raw.scoped();

      await Promise.all([
        (async () => {
          await first.publishDeliverableWallpaper('kept', { profileId: 'owner' });
          await first.publishDeliverableWallpaper('erased', { profileId: 'owner' });
          await first.deleteWallpaper('erased');
          await first.publishProfile(
            buildProfile('artist', 'artist', {
              displayName: 'First Artist',
              claimGeneration: 2,
              version: 2,
              aliases: [{ handle: 'former', claimGeneration: 1 }],
            })
          );
          await first.publishProfile(buildProfile('erased', 'erased', { version: 1 }));
          await first.eraseProfile('erased', 2);
        })(),
        (async () => {
          await second.publishDeliverableWallpaper('kept', { profileId: 'owner' });
          await second.publishDeliverableWallpaper('erased', { profileId: 'owner' });
          await second.publishProfile(
            buildProfile('artist', 'artist', {
              displayName: 'Second Artist',
              claimGeneration: 2,
              version: 2,
              aliases: [{ handle: 'former', claimGeneration: 1 }],
            })
          );
          await second.publishProfile(buildProfile('erased', 'erased', { version: 1 }));
        })(),
      ]);

      await Promise.all([
        (async () => {
          await first.expectVisibleWallpapers(['kept'], { profileId: 'owner', first: 10 });
          await first.expectWallpaperAbsent('erased');
          await first.expectHandleResolvesTo('artist', {
            canonicalHandle: 'artist',
            profileId: 'artist',
            profile: { displayName: 'First Artist' },
          });
          await first.expectHandleResolvesTo('former', {
            canonicalHandle: 'artist',
            isAlias: true,
            profileId: 'artist',
            profile: { displayName: 'First Artist' },
          });
          await first.expectProfileAbsent('erased');
          await first.expectHandleUnknown('erased');
        })(),
        (async () => {
          await second.expectVisibleWallpapers(['erased', 'kept'], {
            profileId: 'owner',
            first: 10,
          });
          await second.expectWallpaperVisible('erased');
          await second.expectHandleResolvesTo('artist', {
            canonicalHandle: 'artist',
            profileId: 'artist',
            profile: { displayName: 'Second Artist' },
          });
          await second.expectHandleResolvesTo('former', {
            canonicalHandle: 'artist',
            isAlias: true,
            profileId: 'artist',
            profile: { displayName: 'Second Artist' },
          });
          await second.expectProfileVisible('erased');
          await second.expectHandleResolvesTo('erased', { profileId: 'erased' });
        })(),
      ]);
    });
  });
}
