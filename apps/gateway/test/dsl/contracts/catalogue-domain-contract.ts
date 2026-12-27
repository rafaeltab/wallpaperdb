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

      const found = dsl.expectValue(await dsl.getWallpaper(wallpaperId));
      expect(found).toMatchObject({ wallpaperId, profileId, asset: { id: assetId } });
    });
  });

  it('browses contributor wallpapers across multiple pages', async () => {
    await withDsl(async (dsl) => {
      const profileId = `prof_contract_${dsl.driver.kind}_page`;
      const firstId = `wlpr_contract_${dsl.driver.kind}_page_a`;
      const secondId = `wlpr_contract_${dsl.driver.kind}_page_b`;

      await dsl.publishDeliverableWallpaper(firstId, { profileId, assetId: `asset_${firstId}` });
      await dsl.publishDeliverableWallpaper(secondId, { profileId, assetId: `asset_${secondId}` });

      const firstPage = dsl.expectFoundWallpapers(
        await dsl.browseWallpapers({ profileId, first: 1 })
      );
      expect(firstPage.wallpapers.map((item) => item.wallpaperId)).toEqual([firstId]);
      expect(firstPage.pageInfo.hasNextPage).toBe(true);

      const secondPage = dsl.expectFoundWallpapers(
        await dsl.browseWallpapers({
          profileId,
          first: 1,
          after: firstPage.pageInfo.endCursor ?? '',
        })
      );
      expect(secondPage.wallpapers.map((item) => item.wallpaperId)).toEqual([secondId]);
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

      const page = dsl.expectFoundWallpapers(
        await dsl.browseWallpapers({
          profileId,
          color: { targets: [{ color: '#ff0000' }] },
          first: 10,
        })
      );
      expect(page.wallpapers.map((item) => item.wallpaperId)).toEqual([wallpaperId]);
    });
  });

  it('removes a deleted wallpaper from direct lookup and browse results', async () => {
    await withDsl(async (dsl) => {
      const profileId = `prof_contract_${dsl.driver.kind}_del`;
      const wallpaperId = `wlpr_contract_${dsl.driver.kind}_del`;
      const assetId = `asset_contract_${dsl.driver.kind}_del`;

      await dsl.publishDeliverableWallpaper(wallpaperId, { profileId, assetId });
      expect(dsl.expectValue(await dsl.getWallpaper(wallpaperId))).not.toBeNull();

      await dsl.deleteWallpaper(wallpaperId, { assetId });

      expect(dsl.expectValue(await dsl.getWallpaper(wallpaperId))).toBeNull();
      const page = dsl.expectFoundWallpapers(await dsl.browseWallpapers({ profileId, first: 10 }));
      expect(page.wallpapers).toEqual([]);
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

      expect(dsl.expectValue(await dsl.getProfile(profile.id))).toMatchObject({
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

      expect(
        dsl.expectValue(await dsl.getProfileByHandle(profile.handle.toUpperCase()))
      ).toMatchObject({
        canonicalHandle: profile.handle,
        isAlias: false,
        profile: { id: profile.id },
      });
      expect(
        dsl.expectValue(await dsl.getProfileByHandle(`FORMER-${suffix.toUpperCase()}`))
      ).toMatchObject({
        canonicalHandle: profile.handle,
        isAlias: true,
        profile: { id: profile.id },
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

      const results = dsl.expectFoundProfiles(
        await dsl.searchProfiles({ query: profile.handle, first: 10 })
      );
      expect(results.profiles.map((item) => item.id)).toContain(profile.id);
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
      expect(dsl.expectValue(await dsl.getProfile(profile.id))).not.toBeNull();

      await dsl.eraseProfile(profile.id, 3);

      expect(dsl.expectValue(await dsl.getProfile(profile.id))).toBeNull();
      expect(dsl.expectValue(await dsl.getProfileByHandle(profile.handle))).toBeNull();
      expect(dsl.expectValue(await dsl.getProfileByHandle(`old-${suffix}`))).toBeNull();
      const results = dsl.expectFoundProfiles(
        await dsl.searchProfiles({ query: profile.handle, first: 10 })
      );
      expect(results.profiles.map((item) => item.id)).not.toContain(profile.id);
    });
  });
}
