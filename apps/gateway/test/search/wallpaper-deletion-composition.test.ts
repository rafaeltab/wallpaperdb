import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { originalOnly } from '../helpers/capabilities.js';
import { serviceCompositionTests } from '../helpers/tags.js';
import { searchSetupTimeout } from '../search-fixture.js';
import { createGatewayTester } from '../setup.js';

const timestamp = '2026-09-15T12:00:00.000Z';

describe('Wallpaper deletion with real adapters', () => {
  const tester = createGatewayTester();
  beforeAll(async () => {
    await tester.setup();
  }, searchSetupTimeout);
  afterAll(async () => {
    await tester.destroy();
  });

  it(
    'removes a deleted wallpaper from GraphQL and keeps it out when its publication is redelivered',
    serviceCompositionTests,
    async () => {
      const profileId = 'user_gateway_deletion';
      const js = await tester.nats.getJsClient();
      const publishWallpaper = async (id: string, eventId = `evt_publish_${id}`) => {
        const assetId = `asset_${id}`;
        await js.publish(
          'asset.capabilities',
          JSON.stringify({
            specversion: '1.0',
            source: 'https://wallpaperdb/asset',
            id: `evt_cap_${eventId}`,
            type: 'asset.capabilities',
            time: timestamp,
            datacontenttype: 'application/json',
            data: { assetId, revision: '1', terminal: false, ...originalOnly },
          })
        );
        await js.publish(
          'wallpaper.published',
          JSON.stringify({
            specversion: '1.0',
            source: 'https://wallpaperdb/wallpaper',
            id: eventId,
            type: 'wallpaper.published',
            time: timestamp,
            datacontenttype: 'application/json',
            data: {
              wallpaperId: id,
              contributorId: profileId,
              assetId,
              firstSourceId: `src_${id}`,
              initialAnalysisSourceId: `src_${id}`,
            },
          })
        );
      };
      const catalogue = async () => {
        const response = await tester.getApp().inject({
          method: 'POST',
          url: '/graphql',
          payload: {
            query: `{
              getWallpaper(wallpaperId: "wlpr_deleted") { wallpaperId }
              searchWallpapers(filter:{profileId:"${profileId}"}) { edges { node { wallpaperId } } }
            }`,
          },
        });
        return response.json().data;
      };
      const edges = (...ids: string[]) => ids.map((wallpaperId) => ({ node: { wallpaperId } }));

      await publishWallpaper('wlpr_deleted');
      await expect.poll(catalogue, { timeout: 10000, interval: 25 }).toEqual({
        getWallpaper: { wallpaperId: 'wlpr_deleted' },
        searchWallpapers: { edges: edges('wlpr_deleted') },
      });
      await js.publish(
        'wallpaper.deleted',
        JSON.stringify({
          specversion: '1.0',
          source: 'https://wallpaperdb/wallpaper',
          id: 'evt_deleted',
          type: 'wallpaper.deleted',
          time: timestamp,
          datacontenttype: 'application/json',
          data: { wallpaperId: 'wlpr_deleted', assetId: 'asset_wlpr_deleted', version: 2 },
        })
      );
      await expect
        .poll(catalogue, { timeout: 10000, interval: 25 })
        .toEqual({ getWallpaper: null, searchWallpapers: { edges: [] } });
      // Publications are handled in order, so the last one shows that the redelivery was handled too.
      await publishWallpaper('wlpr_deleted', 'evt_redelivered');
      await publishWallpaper('wlpr_kept');
      await expect
        .poll(catalogue, { timeout: 10000, interval: 25 })
        .toEqual({ getWallpaper: null, searchWallpapers: { edges: edges('wlpr_kept') } });
    }
  );
});
