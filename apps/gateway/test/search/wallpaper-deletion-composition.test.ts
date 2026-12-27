import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { gatewayDsl } from '../dsl/gateway.js';
import { openSearchDsl } from '../dsl/opensearch.js';
import { serviceCompositionTests } from '../helpers/tags.js';

describe('Wallpaper deletion with real adapters', () => {
  const gateway = gatewayDsl.withRealAdapters();
  beforeAll(() => gateway.setup(), openSearchDsl.setupTimeout);
  afterAll(() => gateway.destroy());

  it(
    'removes a deleted wallpaper from GraphQL and keeps it out when its publication is redelivered',
    serviceCompositionTests,
    async () => {
      const contributor = 'user_gateway_deletion';
      const catalogue = async () => {
        const response = await gateway.app.query(`{
          getWallpaper(wallpaperId: "wlpr_deleted") { wallpaperId }
          searchWallpapers(filter:{profileId:"${contributor}"}) { edges { node { wallpaperId } } }
        }`);
        return response.body.data;
      };
      const edges = (...ids: string[]) => ids.map((wallpaperId) => ({ node: { wallpaperId } }));

      await gateway.publishDeliverableWallpaper({
        wallpaperId: 'wlpr_deleted',
        profileId: contributor,
      });
      await expect.poll(catalogue, { timeout: 10000, interval: 25 }).toEqual({
        getWallpaper: { wallpaperId: 'wlpr_deleted' },
        searchWallpapers: { edges: edges('wlpr_deleted') },
      });

      await gateway.deleteWallpaper({ wallpaperId: 'wlpr_deleted', version: 2 });
      await expect
        .poll(catalogue, { timeout: 10000, interval: 25 })
        .toEqual({ getWallpaper: null, searchWallpapers: { edges: [] } });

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
        .toEqual({ getWallpaper: null, searchWallpapers: { edges: edges('wlpr_kept') } });
    }
  );
});
