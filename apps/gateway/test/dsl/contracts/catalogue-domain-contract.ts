import { expect, it } from 'vitest';
import type { CatalogueDomainDsl } from '../catalogue-dsl.js';
import { buildProfile } from '../domain/catalogue.js';

export function catalogueDomainContract(
  acquire: () => Promise<CatalogueDomainDsl>,
  options: { readonly release?: (dsl: CatalogueDomainDsl) => Promise<void> } = {}
) {
  const withDsl = async (run: (dsl: CatalogueDomainDsl) => Promise<void>) => {
    const dsl = await acquire();
    try {
      await run(dsl);
    } finally {
      if (options.release) {
        await options.release(dsl);
      } else {
        await dsl.close();
      }
    }
  };

  it('publishes a deliverable wallpaper and retrieves it by ID', async () => {
    await withDsl(async (dsl) => {
      const profileId = `prof_contract_${dsl.driver.kind}_get`;
      const wallpaperId = `wlpr_contract_${dsl.driver.kind}_get`;
      const assetId = `asset_contract_${dsl.driver.kind}_get`;

      await dsl.publishDeliverableWallpaper(wallpaperId, { profileId, assetId });

      await dsl.expectWallpaperVisible(wallpaperId, {
        wallpaperId,
        profileId,
        asset: { id: assetId },
      });
    });
  });

  it('browses contributor wallpapers across multiple pages', async () => {
    await withDsl(async (dsl) => {
      const profileId = `prof_contract_${dsl.driver.kind}_page`;
      const firstId = `wlpr_contract_${dsl.driver.kind}_page_a`;
      const secondId = `wlpr_contract_${dsl.driver.kind}_page_b`;

      await dsl.publishDeliverableWallpaper(firstId, { profileId, assetId: `asset_${firstId}` });
      await dsl.publishDeliverableWallpaper(secondId, { profileId, assetId: `asset_${secondId}` });

      const firstPage = await dsl.expectVisibleWallpapers([firstId], { profileId, first: 1 });
      expect(firstPage.pageInfo.hasNextPage).toBe(true);

      const secondPage = await dsl.expectVisibleWallpapers([secondId], {
        profileId,
        first: 1,
        after: firstPage.pageInfo.endCursor ?? '',
      });
      expect(secondPage.pageInfo.hasNextPage).toBe(false);
    });
  });

  it('ranks a color-measured wallpaper through color search', async () => {
    await withDsl(async (dsl) => {
      const profileId = `prof_contract_${dsl.driver.kind}_color`;
      const wallpaperId = `wlpr_contract_${dsl.driver.kind}_color`;
      const assetId = `asset_contract_${dsl.driver.kind}_color`;
      const sourceId = `source_contract_${dsl.driver.kind}_color`;

      await dsl.publishDeliverableWallpaper(wallpaperId, { profileId, assetId, sourceId });
      await dsl.measureColors(assetId, sourceId, { name: 'red' });

      await dsl.expectVisibleWallpapers([wallpaperId], {
        profileId,
        color: { targets: [{ color: '#ff0000' }] },
        first: 10,
      });
    });
  });

  it('excludes wallpapers whose color measurements belong to a different source', async () => {
    await withDsl(async (dsl) => {
      const profileId = `prof_contract_${dsl.driver.kind}_mismatch`;
      const wallpaperId = `wlpr_contract_${dsl.driver.kind}_mismatch`;
      const assetId = `asset_contract_${dsl.driver.kind}_mismatch`;

      await dsl.publishDeliverableWallpaper(wallpaperId, {
        profileId,
        assetId,
        sourceId: `source_expected_${dsl.driver.kind}`,
      });
      await dsl.measureColors(assetId, `source_other_${dsl.driver.kind}`, { name: 'red' });

      await dsl.expectVisibleWallpapers([], {
        profileId,
        color: { targets: [{ color: '#ff0000' }] },
        first: 10,
      });
    });
  });

  it('paginates color-ranked wallpapers across multiple pages', async () => {
    await withDsl(async (dsl) => {
      const profileId = `prof_contract_${dsl.driver.kind}_colpage`;
      const firstId = `wlpr_contract_${dsl.driver.kind}_col_a`;
      const secondId = `wlpr_contract_${dsl.driver.kind}_col_b`;

      await dsl.publishDeliverableWallpaper(firstId, {
        profileId,
        assetId: `asset_${firstId}`,
        sourceId: `source_${firstId}`,
      });
      await dsl.publishDeliverableWallpaper(secondId, {
        profileId,
        assetId: `asset_${secondId}`,
        sourceId: `source_${secondId}`,
      });
      await dsl.measureColors(`asset_${firstId}`, `source_${firstId}`, { name: 'red' });
      await dsl.measureColors(`asset_${secondId}`, `source_${secondId}`, { name: 'red' });

      const color = { targets: [{ color: '#ff0000' }] };
      const firstPage = await dsl.expectVisibleWallpapers([firstId], {
        profileId,
        color,
        first: 1,
      });
      await dsl.expectVisibleWallpapers([secondId], {
        profileId,
        color,
        first: 1,
        after: firstPage.pageInfo.endCursor ?? '',
      });
    });
  });

  it('paginates mixed-case Profile IDs in consistent code-unit order', async () => {
    await withDsl(async (dsl) => {
      const token = `casematch${dsl.driver.kind.replaceAll('-', '')}`;
      const lowerId = `a-${token}`;
      const upperId = `B-${token}`;

      await dsl.publishProfile(buildProfile(lowerId, `lower-${token}`, { displayName: token }));
      await dsl.publishProfile(buildProfile(upperId, `upper-${token}`, { displayName: token }));

      const firstPage = dsl.expectFoundProfiles(
        await dsl.searchProfiles({ query: token, first: 1 })
      );
      const secondPage = dsl.expectFoundProfiles(
        await dsl.searchProfiles({
          query: token,
          first: 1,
          after: firstPage.pageInfo.endCursor ?? '',
        })
      );
      expect([
        ...firstPage.profiles.map((item) => item.id),
        ...secondPage.profiles.map((item) => item.id),
      ]).toEqual([upperId, lowerId]);
    });
  });

  it('removes a deleted wallpaper from direct lookup and browse results', async () => {
    await withDsl(async (dsl) => {
      const profileId = `prof_contract_${dsl.driver.kind}_del`;
      const wallpaperId = `wlpr_contract_${dsl.driver.kind}_del`;
      const assetId = `asset_contract_${dsl.driver.kind}_del`;

      await dsl.publishDeliverableWallpaper(wallpaperId, { profileId, assetId });
      await dsl.expectWallpaperVisible(wallpaperId);

      await dsl.deleteWallpaper(wallpaperId, { assetId });

      await dsl.expectWallpaperAbsent(wallpaperId);
      await dsl.expectVisibleWallpapers([], { profileId, first: 10 });
    });
  });

  it('publishes a Profile and retrieves it by ID and batch lookup', async () => {
    await withDsl(async (dsl) => {
      const suffix = `${dsl.driver.kind}-get`;
      const profile = buildProfile(`prof-${suffix}`, `artist-${suffix}`, {
        displayName: `Aurora ${suffix}`,
        biographyMarkdown: 'Bio text',
        claimGeneration: 2,
        version: 2,
      });

      await dsl.publishProfile(profile);

      await dsl.expectProfileVisible(profile.id, {
        id: profile.id,
        handle: profile.handle,
        displayName: profile.displayName,
        biographyMarkdown: profile.biographyMarkdown,
        version: 2,
      });
      const batch = dsl.expectValue(await dsl.getProfiles([profile.id, `missing-${suffix}`]));
      expect(batch[0]).toMatchObject({ id: profile.id });
      expect(batch[1]).toBeNull();
    });
  });

  it('resolves a Profile by canonical Handle and case-insensitive alias', async () => {
    await withDsl(async (dsl) => {
      const suffix = `${dsl.driver.kind}-handle`;
      const profile = buildProfile(`prof-${suffix}`, `artist-${suffix}`, {
        claimGeneration: 2,
        version: 2,
        aliases: [{ handle: `former-${suffix}`, claimGeneration: 1 }],
      });

      await dsl.publishProfile(profile);

      await dsl.expectHandleResolvesTo(profile.handle.toUpperCase(), {
        canonicalHandle: profile.handle,
        isAlias: false,
        profileId: profile.id,
      });
      await dsl.expectHandleResolvesTo(`FORMER-${suffix.toUpperCase()}`, {
        canonicalHandle: profile.handle,
        isAlias: true,
        profileId: profile.id,
      });
    });
  });

  it('discovers a published Profile through Profile search', async () => {
    await withDsl(async (dsl) => {
      const suffix = `${dsl.driver.kind}-search`;
      const profile = buildProfile(`prof-${suffix}`, `discover-${suffix}`, {
        displayName: `Aurora ${suffix}`,
      });

      await dsl.publishProfile(profile);

      await dsl.expectProfileSearchContains({ query: profile.handle, first: 10 }, profile.id);
    });
  });

  it('erases a Profile and hides it from ID, Handle, alias, and search reads', async () => {
    await withDsl(async (dsl) => {
      const suffix = `${dsl.driver.kind}-erase`;
      const profile = buildProfile(`prof-${suffix}`, `erased-${suffix}`, {
        displayName: `Erased ${suffix}`,
        claimGeneration: 2,
        version: 2,
        aliases: [{ handle: `old-${suffix}`, claimGeneration: 1 }],
      });

      await dsl.publishProfile(profile);
      await dsl.expectProfileVisible(profile.id);

      await dsl.eraseProfile(profile.id, 3);

      await dsl.expectProfileAbsent(profile.id);
      await dsl.expectHandleUnknown(profile.handle);
      await dsl.expectHandleUnknown(`old-${suffix}`);
      await dsl.expectProfileSearchExcludes({ query: profile.handle, first: 10 }, profile.id);
    });
  });
}
