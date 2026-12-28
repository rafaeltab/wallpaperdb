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
      const ids = stack.aliases();
      const wallpaperId = ids.wallpaper('kept');
      const profileId = ids.profile('owner');
      const assetId = ids.asset('kept');
      const sourceId = ids.source('kept');

      await stack.publishDeliverableWallpaper({
        wallpaperId,
        profileId,
        assetId,
        sourceId,
        eventId: ids.event('published'),
      });

      await stack.app.expectWallpaperEventuallyVisible(wallpaperId, {
        wallpaperId,
        profileId,
        asset: { id: assetId },
      });

      const jsm = await (await stack.nats.getConnection()).jetstreamManager();
      const consumers = await jsm.consumers.list('WALLPAPER').next();
      expect(consumers.map((consumer) => consumer.name)).not.toContain(
        'gateway-wallpaper-variant-available'
      );

      await stack.app.expectHealthy({ opensearch: true, nats: true, otel: true });
      await stack.app.expectEventuallyReady(10_000);
    }
  );

  it(
    'projects retained actual-image measurements into the complete bank and default GraphQL ranking',
    serviceCompositionTests,
    async () => {
      const ids = stack.aliases();
      const id = ids.wallpaper('colored');
      const profileId = ids.profile('owner');
      const assetId = ids.asset('colored');
      const sourceId = ids.source('colored');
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
        eventId: ids.event('published'),
      });

      const expectedPage = {
        wallpapers: [{ wallpaperId: id, profileId }],
        pageInfo: { endCursor: expect.any(String) },
      };
      await expect
        .poll(
          () =>
            stack.app.browseWallpapers({
              profileId,
              color: { targets: [{ color: '#ff0000' }] },
              first: 2,
            }),
          { timeout: 10000, interval: 25 }
        )
        .toMatchObject(expectedPage);
      expect(
        await stack.app.browseWallpapers({
          profileId,
          color: {
            mode: 'proportions',
            targets: [
              { color: '#ff0000', percent: 100 },
              { name: 'red', percent: 100 },
            ],
          },
          first: 2,
        })
      ).toMatchObject(expectedPage);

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
      const ids = stack.aliases();
      const id = ids.wallpaper('joined');
      const assetId = ids.asset('joined');
      const sourceId = ids.source('joined');
      const measured = buildAssetColorsMeasured(assetId, sourceId, {
        occurredAt: timestamp,
      });
      await stack.publishWallpaper({
        wallpaperId: id,
        profileId: ids.profile('owner'),
        assetId: measured.assetId,
        sourceId: measured.sourceId,
        eventId: ids.event('wallpaper'),
      });
      await stack.publishAssetColors({
        assetId: measured.assetId,
        sourceId: measured.sourceId,
        eventId: ids.event('colors'),
      });

      await expect
        .poll(() => stack.readWallpaperSource(id), { timeout: 10000, interval: 25 })
        .toMatchObject({
          colorSnapshot: {
            descriptor: measured.descriptor,
            original: { owner: 'asset', assetId, sourceId },
          },
        });
    }
  );

  it(
    'projects a Profile update into public discovery and canonical alias resolution',
    serviceCompositionTests,
    async () => {
      const ids = stack.aliases();
      const profileId = ids.profile('artist');
      const handle = ids.handle('artist');
      const formerHandle = ids.handle('former');
      const pictureAssetId = ids.asset('picture');
      const event: ProfileUpdatedEvent = {
        eventId: ids.event('profile-updated'),
        eventType: 'profile.updated',
        timestamp,
        change: {
          type: 'picture-changed',
          before: null,
          after: pictureAssetId,
          source: 'upload',
          asset: null,
        },
        profile: {
          id: profileId,
          handle,
          displayName: 'Integration Artist',
          biographyMarkdown: '  # Authored biography\n\n**Preserved**\n',
          pictureAssetId,
          claimGeneration: 2,
          aliases: [
            {
              handle: formerHandle,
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

      const requestedAlias = ids.handleQuery('FORMER');
      await expect
        .poll(
          async () => {
            const [profileByHandle, searchProfiles] = await Promise.all([
              stack.app.getProfileByHandle(requestedAlias),
              stack.app.searchProfiles({ query: handle }),
            ]);
            return { profileByHandle, searchProfiles };
          },
          { timeout: 10000, interval: 25 }
        )
        .toMatchObject({
          profileByHandle: {
            requestedHandle: requestedAlias,
            isAlias: true,
            canonicalHandle: handle,
            profile: {
              id: profileId,
              version: 2,
              biographyMarkdown: event.profile.biographyMarkdown,
              pictureAssetId,
            },
          },
          searchProfiles: {
            profiles: [{ id: profileId, handle }],
          },
        });
    }
  );

  it(
    'creates named indexes with independent Profile and color-search mappings, and starts idempotently',
    drivenAdapterIntegrationTests,
    async () => {
      const ids = stack.aliases();
      const wallpaperIndex = stack.search.index(ids.index('lifecycle-wallpapers'));
      const profileIndex = stack.search.index(ids.index('lifecycle-profiles'));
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
      const ids = stack.aliases();
      const wallpaperIndex = stack.search.index(ids.index('concurrent-wallpapers'));
      const profileIndex = stack.search.index(ids.index('concurrent-profiles'));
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
      const ids = stack.aliases();
      const wallpaperIndex = stack.search.index(ids.index('failed-startup-wallpapers'));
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
      await stack.app.expectHealthy();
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
