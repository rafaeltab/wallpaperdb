import { afterEach, describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';
import { setup as setupCatalogue } from './helpers/catalogue.js';
import { applications, closeApplications, setup } from './helpers/graphql.js';
import { createTestHttpApp } from './helpers/http-fixture.js';
import { drivingAdapterUnitTests } from './helpers/tags.js';

afterEach(closeApplications);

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
    const { query, inbound } = await setup();
    const response = await query(
      `{searchWallpapers(filter:{rendition:{${filter}}}){edges{node{wallpaperId}}}}`
    );
    expect(response.body.errors).toBeUndefined();
    expect(inbound.calls).toEqual([{ operation: 'search', input: { rendition } }]);
  });

  it('admits the shipped browse query with every filter under the production limits', async () => {
    const { read, catalogue } = await setupCatalogue();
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
    const app = await createTestHttpApp(config, { catalogue });
    applications.push(app);
    const response = await app.inject({
      method: 'POST',
      url: '/graphql',
      payload: {
        query: `query($filter:WallpaperFilter,$sort:WallpaperSort,$first:Int,$after:String) {
          searchWallpapers(filter:$filter,sort:$sort,first:$first,after:$after) {
            edges {node {
              wallpaperId profileId
              asset {url capabilities {kind format range gamut coverage {width height}}}
            }}
            pageInfo {hasNextPage hasPreviousPage startCursor endCursor}
          }
        }`,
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
      },
    });
    expect(response.json().errors).toBeUndefined();
    expect(read.selections).toMatchObject([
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
