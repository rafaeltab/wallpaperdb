import type { ProfileUpdatedEvent } from '@wallpaperdb/events';
import { Effect } from 'effect';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { OpenSearchGateway } from '../../src/adapters/opensearch/index.js';
import { createApp } from '../../src/app.js';
import { catalogueDomainContract } from '../dsl/contracts/catalogue-domain-contract.js';
import { buildProfile } from '../dsl/domain/catalogue.js';
import {
  buildAssetCapabilitiesAnnounced,
  buildAssetColorsMeasured,
  buildProfilePublished,
  buildWallpaperPublished,
} from '../dsl/domain/events.js';
import { gatewayDsl } from '../dsl/index.js';
import { acquireSearchFixture, createSearchFixture } from '../search-fixture.js';
import { drivenAdapterIntegrationTests, serviceCompositionTests } from '../tags.js';

const timestamp = '2026-09-15T12:00:00.000Z';

describe('Gateway composition with real adapters', () => {
  const stack = gatewayDsl.withRealStack();
  const adapters: Array<Awaited<ReturnType<typeof acquireSearchFixture>>> = [];

  beforeAll(() => stack.setup(), gatewayDsl.openSearch.setupTimeout);
  afterEach(async () => {
    await Promise.all(adapters.splice(0).map((adapter) => adapter.dispose()));
  });
  afterAll(() => stack.destroy());

  describe('Catalogue domain contract (full real-stack driver)', serviceCompositionTests, () => {
    const catalogue = gatewayDsl.catalogue.withRealStack(stack);
    catalogueDomainContract(async () => catalogue, { release: async () => {} });
  });

  async function adapter(wallpaperIndex: string, profileIndex: string) {
    const value = await acquireSearchFixture({
      url: stack.search.options.url,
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
      await stack.publishDeliverableWallpaper({
        wallpaperId: 'wlpr_gateway_integration',
        profileId: 'user_gateway_integration',
        assetId: 'asset_gateway_integration',
        sourceId: 'source_gateway_integration',
        eventId: 'evt_gateway_published',
      });

      await expect
        .poll(() => stack.app.getWallpaper('wlpr_gateway_integration'), {
          timeout: 10000,
          interval: 25,
        })
        .toMatchObject({
          wallpaperId: 'wlpr_gateway_integration',
          profileId: 'user_gateway_integration',
          asset: { id: 'asset_gateway_integration' },
        });

      const jsm = await (await stack.nats.getConnection()).jetstreamManager();
      const consumers = await jsm.consumers.list('WALLPAPER').next();
      expect(consumers.map((consumer) => consumer.name)).not.toContain(
        'gateway-wallpaper-variant-available'
      );

      const health = await stack.app.health();
      expect(health.statusCode).toBe(200);
      expect(health.json()).toMatchObject({
        status: 'healthy',
        checks: { opensearch: true, nats: true, otel: true },
      });
      await expect
        .poll(async () => (await stack.app.ready()).json(), { timeout: 10_000 })
        .toMatchObject({ ready: true });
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
      const measured = buildAssetColorsMeasured(assetId, sourceId, { occurredAt: timestamp });
      // This descriptor is the frozen extraction result of color-extractor's red.png.
      // Its decoding/publication contracts run in that workspace; this seam starts at the event.
      const provenance = {
        ...measured.provenance,
        originalSha256: '3a980711ab31ee89a710d34a74683686cfcae15a9ef3905245e3439837e5d54a',
      };
      await stack.publishCloudEvent(
        'color-extractor',
        'wallpaper.colors.extracted',
        measured.occurrence.id,
        {
          schemaVersion: 2,
          assetId,
          sourceId,
          provenance,
          measurements: measured.descriptor,
        }
      );
      await stack.publishDeliverableWallpaper({
        wallpaperId: id,
        profileId,
        assetId,
        sourceId,
        eventId: 'evt_color_composition_published',
      });

      await expect
        .poll(
          async () => {
            const [vibe, repeated] = await Promise.all([
              stack.app.browseWallpapers({
                profileId,
                color: { targets: [{ color: '#ff0000' }] },
              }),
              stack.app.browseWallpapers({
                profileId,
                color: {
                  mode: 'proportions',
                  targets: [
                    { color: '#ff0000', percent: 100 },
                    { name: 'red', percent: 100 },
                  ],
                },
              }),
            ]);
            return { vibe, repeated };
          },
          { timeout: 10000, interval: 25 }
        )
        .toMatchObject({
          vibe: {
            wallpapers: [{ wallpaperId: id, profileId }],
            pageInfo: { endCursor: expect.any(String) },
          },
          repeated: {
            wallpapers: [{ wallpaperId: id, profileId }],
            pageInfo: { endCursor: expect.any(String) },
          },
        });

      const stored = await stack.readWallpaperSource(id);
      expect(stored).toMatchObject({
        colorReady: 'linked-3-linear-10-v1',
        colorSnapshot: { descriptor: measured.descriptor, provenance },
      });
      expect(stored?.utilities).toBeUndefined();
    }
  );

  it(
    'joins published Wallpaper and Asset color events into one snapshot',
    serviceCompositionTests,
    async () => {
      const id = 'wlpr_asset_colors';
      const measured = buildAssetColorsMeasured('asset_colors', 'source_first', {
        occurredAt: timestamp,
      });
      await stack.publishWallpaper({
        wallpaperId: id,
        profileId: 'user_asset_colors',
        assetId: measured.assetId,
        sourceId: measured.sourceId,
        eventId: 'evt_wallpaper_asset_colors',
      });
      await stack.publishAssetColors({
        assetId: measured.assetId,
        sourceId: measured.sourceId,
        eventId: 'evt_color-extractor_asset_colors',
      });

      await expect
        .poll(() => stack.readWallpaperSource(id), { timeout: 10000, interval: 25 })
        .toMatchObject({
          colorSnapshot: {
            descriptor: measured.descriptor,
            original: { owner: 'asset', assetId: 'asset_colors', sourceId: 'source_first' },
          },
        });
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
          after: 'asset_integration',
          source: 'upload',
          asset: null,
        },
        profile: {
          id: 'profile_discovery_integration',
          handle: 'integration-artist',
          displayName: 'Integration Artist',
          biographyMarkdown: '  # Authored biography\n\n**Preserved**\n',
          pictureAssetId: 'asset_integration',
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
      const js = await stack.nats.getJsClient();
      await js.publish(event.eventType, JSON.stringify(event));

      await expect
        .poll(
          async () => {
            const [profileByHandle, searchProfiles] = await Promise.all([
              stack.app.getProfileByHandle('FORMER-INTEGRATION-ARTIST'),
              stack.app.searchProfiles({ query: 'integration-artist' }),
            ]);
            return { profileByHandle, searchProfiles };
          },
          { timeout: 10000, interval: 25 }
        )
        .toMatchObject({
          profileByHandle: {
            requestedHandle: 'FORMER-INTEGRATION-ARTIST',
            isAlias: true,
            canonicalHandle: 'integration-artist',
            profile: {
              id: event.profile.id,
              version: 2,
              biographyMarkdown: event.profile.biographyMarkdown,
              pictureAssetId: 'asset_integration',
            },
          },
          searchProfiles: {
            profiles: [{ id: event.profile.id, handle: 'integration-artist' }],
          },
        });
    }
  );

  it(
    'creates named indexes with independent Profile and color-search mappings, and starts idempotently',
    drivenAdapterIntegrationTests,
    async () => {
      const wallpaperIndex = stack.search.index('lifecycle_wallpapers');
      const profileIndex = stack.search.index('lifecycle_profiles');
      const search = await adapter(wallpaperIndex, profileIndex);
      const repeated = await adapter(wallpaperIndex, profileIndex);
      expect(await Effect.runPromise(search.check())).toBe(true);
      expect(await Effect.runPromise(repeated.check())).toBe(true);

      const mappings = await stack.getIndexMapping([wallpaperIndex, profileIndex]);
      expect(mappings).toMatchObject({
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
      const settings = await stack.getIndexSettings(wallpaperIndex);
      expect(settings).toMatchObject({
        [wallpaperIndex]: {
          settings: { index: { mapping: { total_fields: { limit: '10100' } } } },
        },
      });
    }
  );

  it(
    'converges concurrent gateway startup on the same index names',
    drivenAdapterIntegrationTests,
    async () => {
      const wallpaperIndex = stack.search.index('concurrent_wallpapers');
      const profileIndex = stack.search.index('concurrent_profiles');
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
      const wallpaperIndex = stack.search.index('failed_startup_wallpapers');
      await expect(
        createApp(
          {
            ...stack.getGatewayConfig(),
            opensearchIndex: wallpaperIndex,
            natsUrl: 'nats://127.0.0.1:1',
          },
          { logger: false, enableOtel: false }
        )
      ).rejects.toMatchObject({ _tag: 'NatsProjectionStartupError' });

      expect(await stack.indexExists(wallpaperIndex)).toBe(true);
      // The already-running gateway remains independently owned and healthy.
      expect((await stack.app.health()).statusCode).toBe(200);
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
      try {
        for (const [search, name] of [
          [first, 'first'],
          [second, 'second'],
        ] satisfies [OpenSearchGateway, string][]) {
          expect(
            await Effect.runPromise(
              search.projectionStore.apply(
                buildWallpaperPublished('shared-wallpaper', {
                  profileId: name,
                  occurredAt: timestamp,
                })
              )
            )
          ).toEqual({ _tag: 'Applied' });
          expect(
            await Effect.runPromise(
              search.projectionStore.apply(
                buildAssetCapabilitiesAnnounced('asset-shared-wallpaper', '1')
              )
            )
          ).toEqual({ _tag: 'Applied' });
          expect(
            await Effect.runPromise(
              search.projectionStore.apply(
                buildProfilePublished(
                  buildProfile('shared-profile', name, {
                    displayName: name,
                    createdAt: timestamp,
                    updatedAt: timestamp,
                  }),
                  { source: 'test', eventId: `profile-${name}`, occurredAt: timestamp }
                )
              )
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
        await stack.createAndCloseIndex(closedIndex);
        await firstFixture.destroy();

        expect(await stack.indexExists(firstFixture.options.wallpaperIndex)).toBe(false);
        expect(await stack.indexExists(firstFixture.options.profileIndex)).toBe(false);
        expect(await stack.indexExists(closedIndex)).toBe(false);
        expect(await Effect.runPromise(second.read.wallpaper('shared-wallpaper'))).toMatchObject({
          profileId: 'second',
        });
        expect(await Effect.runPromise(second.read.profile('shared-profile'))).toMatchObject({
          displayName: 'second',
        });
      } finally {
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
