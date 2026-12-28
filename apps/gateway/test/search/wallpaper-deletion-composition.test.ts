import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { gatewayDsl } from '../dsl/index.js';
import { serviceCompositionTests } from '../tags.js';

describe('Wallpaper deletion with real adapters', () => {
  const gateway = gatewayDsl.withRealStack();
  beforeAll(() => gateway.setup(), gatewayDsl.openSearch.setupTimeout);
  afterAll(() => gateway.destroy());

  it(
    'removes a deleted wallpaper from GraphQL and keeps it out when its publication is redelivered',
    serviceCompositionTests,
    async () => {
      const contributor = 'user_gateway_deletion';
      const catalogue = async () => {
        const [deleted, listed] = await Promise.all([
          gateway.app.getWallpaper('wlpr_deleted'),
          gateway.app.browseWallpapers({ profileId: contributor }),
        ]);
        return {
          getWallpaper: deleted ? { wallpaperId: deleted.wallpaperId } : null,
          searchWallpapers: listed.wallpapers.map(({ wallpaperId }) => wallpaperId),
        };
      };

      await gateway.publishDeliverableWallpaper({
        wallpaperId: 'wlpr_deleted',
        profileId: contributor,
      });
      await expect.poll(catalogue, { timeout: 10000, interval: 25 }).toEqual({
        getWallpaper: { wallpaperId: 'wlpr_deleted' },
        searchWallpapers: ['wlpr_deleted'],
      });

      await gateway.deleteWallpaper({ wallpaperId: 'wlpr_deleted', version: 2 });
      await expect
        .poll(catalogue, { timeout: 10000, interval: 25 })
        .toEqual({ getWallpaper: null, searchWallpapers: [] });

      // Publications are handled in order, so the last one shows that the redelivery was handled too.
      await gateway.publishDeliverableWallpaper({
        wallpaperId: 'wlpr_deleted',
        profileId: contributor,
        eventId: 'evt_redelivered',
      });
      await gateway.publishDeliverableWallpaper({
        wallpaperId: 'wlpr_kept',
        profileId: contributor,
      });
      await expect
        .poll(catalogue, { timeout: 10000, interval: 25 })
        .toEqual({ getWallpaper: null, searchWallpapers: ['wlpr_kept'] });
    }
  );
});
