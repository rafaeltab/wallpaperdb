import { expect, it } from 'vitest';
import type { CatalogueDomainDsl } from '../catalogue-dsl.js';
import { buildProfile } from '../domain/catalogue.js';

/**
 * Shared Gateway Catalogue & Projection domain contract.
 * Executes the exact same domain scenarios identically across swappable protocol drivers
 * (in-process Effect capability, GraphQL/HTTP driving adapter, live OpenSearch driven adapter,
 * and full real stack over NATS + OpenSearch + Fastify/GraphQL).
 */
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

  it('publishes a deliverable wallpaper, reads it back by ID, and browses by contributor', async () => {
    await withDsl(async (dsl) => {
      const profileId = `prof_contract_${dsl.driver.kind}_pub`;
      const wallpaperId = `wlpr_contract_${dsl.driver.kind}_pub`;
      const assetId = `asset_contract_${dsl.driver.kind}_pub`;

      await dsl.publishDeliverableWallpaper(wallpaperId, { profileId, assetId });

      const found = dsl.expectValue(await dsl.getWallpaper(wallpaperId));
      expect(found).toMatchObject({
        wallpaperId,
        profileId,
        asset: { id: assetId },
      });

      const page = dsl.expectFoundWallpapers(await dsl.browseWallpapers({ profileId, first: 10 }));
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

  it('publishes a Profile and resolves it by ID, canonical Handle, alias, and search', async () => {
    await withDsl(async (dsl) => {
      const suffix = `${dsl.driver.kind}-discover`;
      const profile = buildProfile(`prof-${suffix}`, `artist-${suffix}`, {
        displayName: `Aurora ${suffix}`,
        biographyMarkdown: 'Bio text',
        claimGeneration: 2,
        version: 2,
        aliases: [{ handle: `former-${suffix}`, claimGeneration: 1 }],
      });

      await dsl.publishProfile(profile);

      expect(dsl.expectValue(await dsl.getProfile(profile.id))).toMatchObject({
        id: profile.id,
        handle: profile.handle,
        displayName: profile.displayName,
        biographyMarkdown: profile.biographyMarkdown,
        version: 2,
      });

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
