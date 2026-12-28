import type { ProfileUpdatedEvent } from '@wallpaperdb/events';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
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

  async function startSearch(wallpaperIndex: string, profileIndex: string) {
    const value = await acquireSearchFixture({
      url: stack.search.options.url,
      wallpaperIndex,
      profileIndex,
    });
    adapters.push(value);
    return value.client;
  }

  it(
    'projects a published Wallpaper and its Asset capabilities without any retired Variant subject',
    serviceCompositionTests,
    async () => {
      const scope = stack.scoped();

      await scope.publishDeliverableWallpaper('kept', { profileId: 'owner', assetId: 'original' });

      await scope.expectWallpaperVisible('kept', {
        wallpaperId: 'kept',
        profileId: 'owner',
        asset: { id: 'original' },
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
      const scope = stack.scoped();
      const assetId = scope.aliases.asset('colored');
      const sourceId = scope.aliases.source('colored');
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
      await scope.publishDeliverableWallpaper('colored', {
        profileId: 'owner',
        assetId: 'colored',
        sourceId: 'colored',
      });

      const expectedPage = {
        wallpapers: [{ wallpaperId: 'colored', profileId: 'owner' }],
        pageInfo: { endCursor: expect.any(String) },
      };
      expect(
        scope.expectFoundWallpapers(
          await scope.browseWallpapers({
            profileId: 'owner',
            color: { targets: [{ color: '#ff0000' }] },
            first: 2,
          })
        )
      ).toMatchObject(expectedPage);
      expect(
        scope.expectFoundWallpapers(
          await scope.browseWallpapers({
            profileId: 'owner',
            color: {
              mode: 'proportions',
              targets: [
                { color: '#ff0000', percent: 100 },
                { name: 'red', percent: 100 },
              ],
            },
            first: 2,
          })
        )
      ).toMatchObject(expectedPage);

      const stored = await stack.readWallpaperSource(scope.aliases.wallpaper('colored'));
      expect(stored).toMatchObject({
        colorReady: 'linked-3-linear-10-v1',
        colorSnapshot: { descriptor: measured.descriptor, provenance },
      });
      expect(stored?.utilities).toBeUndefined();
    }
  );

  it(
    'claims no more than an acknowledgement for an event that Gateway ignored',
    serviceCompositionTests,
    async () => {
      const scope = stack.scoped();
      await scope.publishDeliverableWallpaper('kept', { profileId: 'owner', version: 2 });

      const outdated = await scope.publishWallpaper('kept', { profileId: 'former', version: 1 });

      await scope.expectWallpaperVisible('kept', { profileId: 'owner' });
      expect(() => scope.expectCompleted(outdated)).toThrow();
      expect(() => scope.expectIgnored(outdated)).toThrow();
      scope.expectAcknowledged(outdated);
    }
  );

  it(
    'joins published Wallpaper and Asset color events into one snapshot',
    serviceCompositionTests,
    async () => {
      const scope = stack.scoped();
      const { aliases } = scope;
      const measured = buildAssetColorsMeasured('asset', 'source', { occurredAt: timestamp });
      await scope.publishWallpaper('joined', {
        profileId: 'owner',
        assetId: measured.assetId,
        sourceId: measured.sourceId,
      });
      await scope.record(measured);

      expect(await stack.readWallpaperSource(aliases.wallpaper('joined'))).toMatchObject({
        colorSnapshot: {
          descriptor: measured.descriptor,
          original: {
            owner: 'asset',
            assetId: aliases.asset('asset'),
            sourceId: aliases.source('source'),
          },
        },
      });
    }
  );

  it(
    'projects a Profile update into public discovery and canonical alias resolution',
    serviceCompositionTests,
    async () => {
      const scope = stack.scoped();
      const { aliases } = scope;
      const pictureAssetId = aliases.asset('picture');
      const event: ProfileUpdatedEvent = {
        eventId: aliases.event('profile-updated'),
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
          id: aliases.profile('artist'),
          handle: aliases.handle('artist'),
          displayName: 'Integration Artist',
          biographyMarkdown: '  # Authored biography\n\n**Preserved**\n',
          pictureAssetId,
          claimGeneration: 2,
          aliases: [
            {
              handle: aliases.handle('former'),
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
      await stack.publish(event.eventType, event);

      await scope.expectHandleResolvesTo('FORMER', {
        requestedHandle: 'FORMER',
        isAlias: true,
        canonicalHandle: 'artist',
        profile: {
          id: 'artist',
          version: 2,
          biographyMarkdown: event.profile.biographyMarkdown,
          pictureAssetId: 'picture',
        },
      });
      expect(
        scope.expectFoundProfiles(await scope.searchProfiles({ query: aliases.handle('artist') }))
      ).toMatchObject({ profiles: [{ id: 'artist', handle: 'artist' }] });
    }
  );

  it(
    'creates named indexes with independent Profile and color-search mappings, and starts idempotently',
    drivenAdapterIntegrationTests,
    async () => {
      const { aliases } = stack.scoped();
      const wallpaperIndex = stack.search.index(aliases.index('lifecycle-wallpapers'));
      const profileIndex = stack.search.index(aliases.index('lifecycle-profiles'));
      const search = await startSearch(wallpaperIndex, profileIndex);
      const repeated = await startSearch(wallpaperIndex, profileIndex);
      expect(await search.isHealthy()).toBe(true);
      expect(await repeated.isHealthy()).toBe(true);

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
      const { aliases } = stack.scoped();
      const wallpaperIndex = stack.search.index(aliases.index('concurrent-wallpapers'));
      const profileIndex = stack.search.index(aliases.index('concurrent-profiles'));
      const [first, second] = await Promise.all([
        startSearch(wallpaperIndex, profileIndex),
        startSearch(wallpaperIndex, profileIndex),
      ]);
      expect(await first.isHealthy()).toBe(true);
      expect(await second.isHealthy()).toBe(true);
    }
  );

  it(
    'fails safely after acquiring search resources when broker startup fails',
    serviceCompositionTests,
    async () => {
      const { aliases } = stack.scoped();
      const wallpaperIndex = stack.search.index(aliases.index('failed-startup-wallpapers'));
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
      const first = firstResource.client;
      const second = secondResource.client;
      try {
        for (const [search, name] of [
          [first, 'first'],
          [second, 'second'],
        ] as const) {
          expect(
            await search.apply(
              buildWallpaperPublished('shared-wallpaper', {
                profileId: name,
                occurredAt: timestamp,
              })
            )
          ).toEqual({ _tag: 'Applied' });
          expect(
            await search.apply(buildAssetCapabilitiesAnnounced('asset-shared-wallpaper', '1'))
          ).toEqual({ _tag: 'Applied' });
          expect(
            await search.apply(
              buildProfilePublished(
                buildProfile('shared-profile', name, {
                  displayName: name,
                  createdAt: timestamp,
                  updatedAt: timestamp,
                }),
                { source: 'test', eventId: `profile-${name}`, occurredAt: timestamp }
              )
            )
          ).toEqual({ _tag: 'Applied' });
        }

        expect(await first.readWallpaper('shared-wallpaper')).toMatchObject({
          profileId: 'first',
        });
        expect(await second.readWallpaper('shared-wallpaper')).toMatchObject({
          profileId: 'second',
        });
        expect(await first.readProfile('shared-profile')).toMatchObject({
          displayName: 'first',
        });
        expect(await second.readProfile('shared-profile')).toMatchObject({
          displayName: 'second',
        });
        expect(await first.readProfileByHandle('second')).toBeNull();
        expect(await second.readProfileByHandle('first')).toBeNull();

        const closedIndex = firstFixture.index('closed');
        await stack.createAndCloseIndex(closedIndex);
        await firstFixture.destroy();

        expect(await stack.indexExists(firstFixture.options.wallpaperIndex)).toBe(false);
        expect(await stack.indexExists(firstFixture.options.profileIndex)).toBe(false);
        expect(await stack.indexExists(closedIndex)).toBe(false);
        expect(await second.readWallpaper('shared-wallpaper')).toMatchObject({
          profileId: 'second',
        });
        expect(await second.readProfile('shared-profile')).toMatchObject({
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
