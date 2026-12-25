import { Client } from '@opensearch-project/opensearch';
import type { ProfileUpdatedEvent } from '@wallpaperdb/events';
import { Effect } from 'effect';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { OpenSearchGateway } from '../../src/adapters/opensearch/index.js';
import { createGatewayTester } from '../setup.js';
import { createApp } from '../../src/app.js';
import {
  acquireSearchFixture,
  createSearchFixture,
  searchSetupTimeout,
} from '../search-fixture.js';
import { announced, originalOnly, published } from '../helpers/capabilities.js';
import { measuredAsset } from '../helpers/colors.js';
import { drivenAdapterIntegrationTests, serviceCompositionTests } from '../helpers/tags.js';

const timestamp = '2026-09-15T12:00:00.000Z';

describe('Gateway composition with real adapters', () => {
  const tester = createGatewayTester();
  const adapters: Array<Awaited<ReturnType<typeof acquireSearchFixture>>> = [];
  beforeAll(async () => {
    await tester.setup();
  }, searchSetupTimeout);
  afterEach(async () => {
    await Promise.all(adapters.splice(0).map((adapter) => adapter.dispose()));
  });
  afterAll(async () => {
    await tester.destroy();
  });

  async function adapter(wallpaperIndex: string, profileIndex: string) {
    const value = await acquireSearchFixture({
      url: tester.search.options.url,
      wallpaperIndex,
      profileIndex,
    });
    adapters.push(value);
    return value.adapter;
  }

  it(
    'projects a published Wallpaper and its Asset capabilities without any retired Variant subject',
    serviceCompositionTests,
    async () => {
      const js = await tester.nats.getJsClient();
      const publish = (source: string, type: string, id: string, data: object) =>
        js.publish(
          type,
          JSON.stringify({
            specversion: '1.0',
            source: `https://wallpaperdb/${source}`,
            id,
            type,
            time: timestamp,
            datacontenttype: 'application/json',
            data,
          })
        );
      await publish('wallpaper', 'wallpaper.published', 'evt_gateway_published', {
        wallpaperId: 'wlpr_gateway_integration',
        contributorId: 'user_gateway_integration',
        assetId: 'asset_gateway_integration',
        firstSourceId: 'source_gateway_integration',
        initialAnalysisSourceId: 'source_gateway_integration',
      });
      await publish('asset', 'asset.capabilities', 'evt_gateway_capabilities', {
        assetId: 'asset_gateway_integration',
        revision: '1',
        terminal: false,
        ...originalOnly,
      });
      const app = tester.getApp();
      await expect
        .poll(
          async () => {
            const response = await app.inject({
              method: 'POST',
              url: '/graphql',
              payload: {
                query:
                  '{ getWallpaper(wallpaperId: "wlpr_gateway_integration") { wallpaperId profileId asset { id } } }',
              },
            });
            return response.json();
          },
          { timeout: 10000, interval: 25 }
        )
        .toEqual({
          data: {
            getWallpaper: {
              wallpaperId: 'wlpr_gateway_integration',
              profileId: 'user_gateway_integration',
              asset: { id: 'asset_gateway_integration' },
            },
          },
        });
      const jsm = await (await tester.nats.getConnection()).jetstreamManager();
      const consumers = await jsm.consumers.list('WALLPAPER').next();
      expect(consumers.map((consumer) => consumer.name)).not.toContain(
        'gateway-wallpaper-variant-available'
      );
      const health = await app.inject({ method: 'GET', url: '/health' });
      expect(health.statusCode).toBe(200);
      expect(health.json()).toMatchObject({
        status: 'healthy',
        checks: { opensearch: true, nats: true, otel: true },
      });
      const ready = await app.inject({ method: 'GET', url: '/ready' });
      expect(ready.statusCode).toBe(200);
      expect(ready.json()).toMatchObject({ ready: true });
    }
  );

  it(
    'projects retained actual-image measurements into the complete bank and default GraphQL ranking',
    serviceCompositionTests,
    async () => {
      const id = 'wlpr_color_composition';
      const profileId = 'user_color_composition';
      const assetId = 'asset_color_composition';
      const sourceId = 'source_color_composition';
      const measured = measuredAsset(assetId, sourceId, timestamp);
      // This descriptor is the frozen extraction result of color-extractor's red.png.
      // Its decoding/publication contracts run in that workspace; this seam starts at the event.
      const provenance = {
        ...measured.provenance,
        originalSha256: '3a980711ab31ee89a710d34a74683686cfcae15a9ef3905245e3439837e5d54a',
      };
      const js = await tester.nats.getJsClient();
      const publish = (source: string, type: string, eventId: string, data: object) =>
        js.publish(
          type,
          JSON.stringify({
            specversion: '1.0',
            source: `https://wallpaperdb/${source}`,
            id: eventId,
            type,
            time: timestamp,
            datacontenttype: 'application/json',
            data,
          })
        );
      await publish('color-extractor', 'wallpaper.colors.extracted', measured.occurrence.id, {
        schemaVersion: 2,
        assetId,
        sourceId,
        provenance,
        measurements: measured.descriptor,
      });
      await publish('wallpaper', 'wallpaper.published', 'evt_color_composition_published', {
        wallpaperId: id,
        contributorId: profileId,
        assetId,
        firstSourceId: sourceId,
        initialAnalysisSourceId: sourceId,
      });
      await publish('asset', 'asset.capabilities', 'evt_color_composition_capabilities', {
        assetId,
        revision: '1',
        terminal: false,
        ...originalOnly,
      });
      await expect
        .poll(
          async () => {
            const response = await tester.getApp().inject({
              method: 'POST',
              url: '/graphql',
              payload: {
                query: `{
              vibe: searchWallpapers(filter:{profileId:"${profileId}"},sort:{color:{targets:[{color:"#ff0000"}]}}) { edges {node{wallpaperId profileId}} pageInfo{endCursor} }
              repeated: searchWallpapers(filter:{profileId:"${profileId}"},sort:{color:{mode:PROPORTIONS,targets:[{color:"#ff0000",percent:100},{name:RED,percent:100}]}}) { edges {node{wallpaperId profileId}} pageInfo{endCursor} }
          }`,
              },
            });
            const body = response.json();
            if (body.errors) throw new Error(JSON.stringify(body.errors));
            return body;
          },
          { timeout: 10000, interval: 25 }
        )
        .toMatchObject({
          data: {
            vibe: {
              edges: [{ node: { wallpaperId: id, profileId } }],
              pageInfo: { endCursor: expect.any(String) },
            },
            repeated: {
              edges: [{ node: { wallpaperId: id, profileId } }],
              pageInfo: { endCursor: expect.any(String) },
            },
          },
        });
      const client = new Client({ node: tester.search.options.url });
      try {
        const result = await client.get({ index: tester.search.options.wallpaperIndex, id });
        expect(result.body._source).toMatchObject({
          colorReady: 'linked-3-linear-10-v1',
          colorSnapshot: { descriptor: measured.descriptor, provenance },
        });
        expect(result.body._source.utilities).toBeUndefined();
      } finally {
        await client.close();
      }
    }
  );

  it(
    'joins published Wallpaper and Asset color events into one snapshot',
    serviceCompositionTests,
    async () => {
      const id = 'wlpr_asset_colors';
      const measured = measuredAsset('asset_colors', 'source_first', timestamp);
      const publish = async (source: string, type: string, data: object) =>
        (await tester.nats.getJsClient()).publish(
          type,
          JSON.stringify({
            specversion: '1.0',
            source: `https://wallpaperdb/${source}`,
            id: `evt_${source}_asset_colors`,
            type,
            time: timestamp,
            datacontenttype: 'application/json',
            data,
          })
        );
      await publish('wallpaper', 'wallpaper.published', {
        wallpaperId: id,
        contributorId: 'user_asset_colors',
        assetId: measured.assetId,
        firstSourceId: measured.sourceId,
        initialAnalysisSourceId: measured.sourceId,
      });
      await publish('color-extractor', 'wallpaper.colors.extracted', {
        schemaVersion: 2,
        assetId: measured.assetId,
        sourceId: measured.sourceId,
        provenance: measured.provenance,
        measurements: measured.descriptor,
      });
      const client = new Client({ node: tester.search.options.url });
      try {
        await expect
          .poll(
            async () => {
              const { body } = await client.mget({
                index: tester.search.options.wallpaperIndex,
                body: { ids: [id] },
              });
              return body.docs[0];
            },
            { timeout: 10000, interval: 25 }
          )
          .toMatchObject({
            _source: {
              colorSnapshot: {
                descriptor: measured.descriptor,
                original: { owner: 'asset', assetId: 'asset_colors', sourceId: 'source_first' },
              },
            },
          });
      } finally {
        await client.close();
      }
    }
  );

  it(
    'projects a Profile update into public discovery and canonical alias resolution',
    serviceCompositionTests,
    async () => {
      const event: ProfileUpdatedEvent = {
        eventId: 'evt_profile_discovery_integration',
        eventType: 'profile.updated',
        timestamp,
        change: {
          type: 'picture-changed',
          before: null,
          after: 'picture_integration',
          source: 'upload',
          asset: {
            id: 'picture_integration',
            storageBucket: 'private-profile-pictures',
            storageKey: 'private/integration.webp',
            mimeType: 'image/webp',
            width: 256,
            height: 256,
            fileSizeBytes: 1024,
          },
        },
        profile: {
          id: 'profile_discovery_integration',
          handle: 'integration-artist',
          displayName: 'Integration Artist',
          biographyMarkdown: '  # Authored biography\n\n**Preserved**\n',
          pictureAssetId: 'picture_integration',
          claimGeneration: 2,
          aliases: [
            {
              handle: 'former-integration-artist',
              claimGeneration: 1,
              createdAt: timestamp,
              expiresAt: null,
            },
          ],
          version: 2,
          createdAt: timestamp,
          updatedAt: timestamp,
        },
      };
      const js = await tester.nats.getJsClient();
      await js.publish(event.eventType, JSON.stringify(event));
      await expect
        .poll(
          async () => {
            const response = await tester.getApp().inject({
              method: 'POST',
              url: '/graphql',
              payload: {
                query: `{
            profileByHandle(handle:"FORMER-INTEGRATION-ARTIST") {
              requestedHandle isAlias canonicalHandle
              profile {id version biographyMarkdown picture{id}}
            }
            searchProfiles(query:"integration-artist") {
              edges {node {id handle}}
            }
          }`,
              },
            });
            return response.json();
          },
          { timeout: 10000, interval: 25 }
        )
        .toEqual({
          data: {
            profileByHandle: {
              requestedHandle: 'FORMER-INTEGRATION-ARTIST',
              isAlias: true,
              canonicalHandle: 'integration-artist',
              profile: {
                id: event.profile.id,
                version: 2,
                biographyMarkdown: event.profile.biographyMarkdown,
                picture: { id: 'picture_integration' },
              },
            },
            searchProfiles: {
              edges: [{ node: { id: event.profile.id, handle: 'integration-artist' } }],
            },
          },
        });
    }
  );

  it(
    'creates named indexes with independent Profile and color-search mappings, and starts idempotently',
    drivenAdapterIntegrationTests,
    async () => {
      const wallpaperIndex = tester.search.index('lifecycle_wallpapers');
      const profileIndex = tester.search.index('lifecycle_profiles');
      const search = await adapter(wallpaperIndex, profileIndex);
      const repeated = await adapter(wallpaperIndex, profileIndex);
      expect(await Effect.runPromise(search.check())).toBe(true);
      expect(await Effect.runPromise(repeated.check())).toBe(true);
      const client = new Client({ node: tester.search.options.url });
      try {
        const mappings = await client.indices.getMapping({
          index: `${wallpaperIndex},${profileIndex}`,
        });
        expect(mappings.body).toMatchObject({
          [wallpaperIndex]: {
            mappings: {
              properties: {
                wallpaperId: { type: 'keyword' },
                asset: { properties: { assetId: { type: 'keyword' } } },
                utilities: { dynamic: 'strict' },
                colorReady: { type: 'keyword' },
              },
            },
          },
          [profileIndex]: {
            mappings: {
              properties: {
                id: { type: 'keyword' },
                handle: { type: 'keyword' },
                version: { type: 'long' },
              },
            },
          },
        });
        const settings = await client.indices.getSettings({ index: wallpaperIndex });
        expect(settings.body).toMatchObject({
          [wallpaperIndex]: {
            settings: { index: { mapping: { total_fields: { limit: '10100' } } } },
          },
        });
      } finally {
        await client.close();
      }
    }
  );

  it(
    'converges concurrent gateway startup on the same index names',
    drivenAdapterIntegrationTests,
    async () => {
      const wallpaperIndex = tester.search.index('concurrent_wallpapers');
      const profileIndex = tester.search.index('concurrent_profiles');
      const [first, second] = await Promise.all([
        adapter(wallpaperIndex, profileIndex),
        adapter(wallpaperIndex, profileIndex),
      ]);
      expect(await Effect.runPromise(first.check())).toBe(true);
      expect(await Effect.runPromise(second.check())).toBe(true);
    }
  );

  it(
    'fails safely after acquiring search resources when broker startup fails',
    serviceCompositionTests,
    async () => {
      const wallpaperIndex = tester.search.index('failed_startup_wallpapers');
      await expect(
        createApp(
          {
            ...tester.getGatewayConfig(),
            opensearchIndex: wallpaperIndex,
            natsUrl: 'nats://127.0.0.1:1',
          },
          { logger: false, enableOtel: false }
        )
      ).rejects.toMatchObject({ _tag: 'NatsProjectionStartupError' });
      const client = new Client({ node: tester.search.options.url });
      try {
        expect((await client.indices.exists({ index: wallpaperIndex })).body).toBe(true);
      } finally {
        await client.close();
      }
      // The already-running gateway remains independently owned and healthy.
      expect((await tester.getApp().inject({ method: 'GET', url: '/health' })).statusCode).toBe(
        200
      );
    }
  );

  it(
    'isolates shared-cluster fixtures and deletes only the owning fixture indices',
    drivenAdapterIntegrationTests,
    async () => {
      const firstFixture = createSearchFixture();
      const secondFixture = createSearchFixture();
      await Promise.all([firstFixture.connect(), secondFixture.connect()]);
      const [firstResource, secondResource] = await Promise.all([
        acquireSearchFixture(firstFixture.options),
        acquireSearchFixture(secondFixture.options),
      ]);
      adapters.push(firstResource, secondResource);
      const first = firstResource.adapter;
      const second = secondResource.adapter;
      const client = new Client({ node: firstFixture.options.url });
      try {
        for (const [search, name] of [
          [first, 'first'],
          [second, 'second'],
        ] satisfies [OpenSearchGateway, string][]) {
          expect(
            await Effect.runPromise(
              search.projectionStore.apply({
                ...published('shared-wallpaper', timestamp),
                profileId: name,
              })
            )
          ).toEqual({ _tag: 'Applied' });
          expect(
            await Effect.runPromise(
              search.projectionStore.apply(announced('asset-shared-wallpaper', '1'))
            )
          ).toEqual({ _tag: 'Applied' });
          expect(
            await Effect.runPromise(
              search.projectionStore.apply({
                _tag: 'ProfilePublished',
                profile: {
                  id: 'shared-profile',
                  displayName: name,
                  handle: name,
                  claimGeneration: 1,
                  biographyMarkdown: '',
                  pictureAssetId: null,
                  version: 1,
                  createdAt: timestamp,
                  updatedAt: timestamp,
                },
                occurrence: { source: 'test', id: `profile-${name}`, occurredAt: timestamp },
              })
            )
          ).toEqual({ _tag: 'Applied' });
        }
        expect(await Effect.runPromise(first.read.wallpaper('shared-wallpaper'))).toMatchObject({
          profileId: 'first',
        });
        expect(await Effect.runPromise(second.read.wallpaper('shared-wallpaper'))).toMatchObject({
          profileId: 'second',
        });
        expect(await Effect.runPromise(first.read.profile('shared-profile'))).toMatchObject({
          displayName: 'first',
        });
        expect(await Effect.runPromise(second.read.profile('shared-profile'))).toMatchObject({
          displayName: 'second',
        });
        expect(await Effect.runPromise(first.read.profileByHandle('second'))).toBeNull();
        expect(await Effect.runPromise(second.read.profileByHandle('first'))).toBeNull();
        const closedIndex = firstFixture.index('closed');
        await client.indices.create({ index: closedIndex });
        await client.indices.close({ index: closedIndex });
        await firstFixture.destroy();
        expect(
          (await client.indices.exists({ index: firstFixture.options.wallpaperIndex })).body
        ).toBe(false);
        expect(
          (await client.indices.exists({ index: firstFixture.options.profileIndex })).body
        ).toBe(false);
        expect((await client.indices.exists({ index: closedIndex })).body).toBe(false);
        expect(await Effect.runPromise(second.read.wallpaper('shared-wallpaper'))).toMatchObject({
          profileId: 'second',
        });
        expect(await Effect.runPromise(second.read.profile('shared-profile'))).toMatchObject({
          displayName: 'second',
        });
      } finally {
        await client.close();
        await Promise.all([firstFixture.destroy(), secondFixture.destroy()]);
      }
    }
  );

  it(
    'fails layer acquisition with a typed startup error when the search cluster is unreachable',
    drivenAdapterIntegrationTests,
    async () => {
      await expect(acquireSearchFixture({ url: 'http://127.0.0.1:1' })).rejects.toMatchObject({
        _tag: 'OpenSearchStartupError',
      });
    }
  );
});
