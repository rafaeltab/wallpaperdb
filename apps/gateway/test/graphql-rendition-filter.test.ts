import { afterEach, describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';
import { gatewayDsl } from './dsl/index.js';
import { drivingAdapterUnitTests } from './tags.js';

afterEach(gatewayDsl.graphql.closeAll);

describe('Rendition filter GraphQL contract', drivingAdapterUnitTests, () => {
  it.each([
    [
      'format:AVIF,range:HDR,motion:ANIMATED,transparency:TRANSPARENT',
      { format: 'avif', range: 'hdr', motion: 'animated', transparency: 'transparent' },
    ],
    [
      'format:JPG,range:SDR,motion:STATIC,transparency:OPAQUE',
      { format: 'jpg', range: 'sdr', motion: 'static', transparency: 'opaque' },
    ],
    ['format:PNG,range:null', { format: 'png' }],
    ['format:WEBP', { format: 'webp' }],
    ['format:GIF', { format: 'gif' }],
    [
      'coverage:{minWidth:1920,minHeight:1080,aspectRatio:{width:16,height:9}}',
      { coverage: { minWidth: 1920, minHeight: 1080, aspectRatio: { width: 16, height: 9 } } },
    ],
    ['coverage:{minWidth:null,minHeight:1080,aspectRatio:null}', { coverage: { minHeight: 1080 } }],
    ['coverage:null', {}],
    ['', {}],
  ])('translates {%s} into the inbound query', async (filter, rendition) => {
    const gateway = await gatewayDsl.graphql.controlled();

    const response = await gateway.query(
      `{ searchWallpapers(filter:{rendition:{${filter}}}) { edges { node { wallpaperId } } } }`
    );

    gateway.expectNoErrors(response);
    expect(gateway.inbound.calls).toEqual([{ operation: 'search', input: { rendition } }]);
  });

  it('admits the shipped browse query with every filter under the production limits', async () => {
    const config = loadConfig({
      NODE_ENV: 'production',
      TRUSTED_PROXIES: '10.0.0.1',
      OPENSEARCH_URL: 'http://127.0.0.1:9200',
      NATS_URL: 'nats://127.0.0.1:4222',
      ASSET_SERVICE_URL: 'http://127.0.0.1:3003',
      USER_SERVICE_URL: 'http://127.0.0.1:3005',
      WALLPAPER_SERVICE_URL: 'http://127.0.0.1:3002',
      COLOR_EXTRACTOR_SERVICE_URL: 'http://127.0.0.1:3006',
      ASSET_PRIVATE_URL: 'http://127.0.0.1:3003',
      CURSOR_SECRET: 'test-secret-000000000000000000000000',
    });
    const gateway = await gatewayDsl.graphql.withRealCatalogue(config);

    const response = await gateway.query(
      `query($filter:WallpaperFilter,$sort:WallpaperSort,$first:Int,$after:String) {
        searchWallpapers(filter:$filter,sort:$sort,first:$first,after:$after) {
          edges {node {
            wallpaperId profileId
            asset {url capabilities {kind format range gamut coverage {width height}}}
          }}
          pageInfo {hasNextPage hasPreviousPage startCursor endCursor}
        }
      }`,
      {
        variables: {
          first: 20,
          filter: {
            profileId: 'profile_a',
            rendition: {
              format: 'AVIF',
              range: 'HDR',
              motion: 'ANIMATED',
              transparency: 'TRANSPARENT',
              coverage: {
                minWidth: 3440,
                minHeight: 1440,
                aspectRatio: { width: 3440, height: 1440 },
              },
            },
          },
          sort: { color: { targets: Array.from({ length: 10 }, () => ({ color: '#FF0000' })) } },
        },
      }
    );

    gateway.expectNoErrors(response);
    expect(gateway.catalogueDriver.wallpaperSelections).toMatchObject([
      {
        size: 21,
        profileId: 'profile_a',
        rendition: {
          format: 'avif',
          range: 'hdr',
          motion: 'animated',
          transparency: 'transparent',
          coverage: { minWidth: 3440, minHeight: 1440 },
        },
        color: { targetCount: 10 },
      },
    ]);
  });
});
