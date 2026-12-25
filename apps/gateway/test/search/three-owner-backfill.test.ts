import { backfillPageSchema } from '@wallpaperdb/backfill';
import {
  createDefaultTesterBuilder,
  DockerTesterBuilder,
  PostgresTesterBuilder,
} from '@wallpaperdb/test-utils';
import { Redacted } from 'effect';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app.js';
import type { Config } from '../../src/config.js';
import { startAssetApplication } from '../helpers/asset-application.js';
import { startColorExtractor } from '../helpers/color-extractor-application.js';
import { serveEmptyOwners } from '../helpers/empty-owners.js';
import { slowNetwork } from '../helpers/slow-network.js';
import { serviceCompositionTests } from '../helpers/tags.js';
import { startWallpaperApplication } from '../helpers/wallpaper-application.js';
import { searchSetupTimeout } from '../search-fixture.js';
import { createGatewayTester } from '../setup.js';

const token = 'gateway-backfill-token-of-more-than-32-characters';
const operatorToken = 'gateway-operator-token-of-more-than-32-characters';
const contributor = 'user_contributor';
const waiting = { timeout: 60_000, interval: 100 };
const sources = ['wallpapers', 'asset-capabilities', 'asset-colors'] as const;
/** Every order of the writes is covered against the store itself. */
const orders = [sources, [...sources].reverse()];
const PostgresTester = createDefaultTesterBuilder()
  .with(DockerTesterBuilder)
  .with(PostgresTesterBuilder)
  .build();

// One order at a time: several new versions writing at once exhaust the shared OpenSearch server.
describe.each(orders)(
  'Gateway filling a new Wallpaper index in the order %s, %s, %s',
  serviceCompositionTests,
  (...order) => {
    const tester = createGatewayTester({ app: false });
    const databases = [
      new PostgresTester().withPostgres(),
      new PostgresTester().withPostgres(),
      new PostgresTester().withPostgres(),
    ] as const;
    const closing: Array<() => Promise<unknown>> = [];
    let wallpapers: Awaited<ReturnType<typeof startWallpaperApplication>>;
    let assets: Awaited<ReturnType<typeof startAssetApplication>>;
    let colors: Awaited<ReturnType<typeof startColorExtractor>>;
    beforeAll(async () => {
      await Promise.all([tester.setup(), ...databases.map((database) => database.setup())]);
      const [forWallpapers, forAssets, forColors] = databases.map((database) => ({
        databaseUrl: database.postgres.config.connectionStrings.fromHost,
        natsUrl: tester.nats.config.endpoints.fromHost,
        token,
      }));
      if (!forWallpapers || !forAssets || !forColors) throw new Error('Expected every database');
      wallpapers = await startWallpaperApplication(forWallpapers);
      closing.push(wallpapers.stop);
      assets = await startAssetApplication(forAssets);
      closing.push(assets.stop);
      colors = await startColorExtractor(forColors);
      closing.push(colors.stop);
    }, searchSetupTimeout);
    afterAll(async () => {
      for (const close of closing.reverse()) await close();
      await Promise.all([...databases.map((database) => database.destroy()), tester.destroy()]);
    });

    /**
     * Gives every owner more than the 100 entities that Gateway reads per page. They stay unrelated,
     * because each complete Wallpaper with colors costs the shared OpenSearch server a lot of memory.
     */
    async function fillFirstPages() {
      const assetIds = Array.from({ length: 100 }, (_, index) => `z-filler-${index}`);
      await wallpapers.publish(contributor, assetIds.length);
      await assets.accept(assetIds);
      await assets.inspect();
      await colors.measure(
        assetIds.map((assetId) => ({ assetId, sourceId: `source-${assetId}`, image: 'red' }))
      );
    }
    /** Publishes Wallpapers whose Assets are accepted and measured. */
    async function contribute(count: number) {
      const published = await wallpapers.publish(contributor, count);
      await assets.accept(published.map(({ assetId }) => assetId));
      await colors.measure(
        published.map(({ assetId, initialAnalysisSourceId: sourceId }) => ({
          assetId,
          sourceId,
          image: 'red',
        }))
      );
      return published;
    }
    /** Every consumer handled every event. */
    async function handled(versions: number) {
      const manager = await (await tester.nats.getConnection()).jetstreamManager();
      await expect
        .poll(async () => {
          const consumers = await Promise.all(
            ['WALLPAPER', 'ASSET'].map((stream) => manager.consumers.list(stream).next())
          );
          const deletions = consumers.flat().filter(({ name }) => name.includes('deleted'));
          expect(deletions).toHaveLength(versions);
          return consumers
            .flat()
            .reduce((sum, info) => sum + info.num_pending + info.num_ack_pending, 0);
        }, waiting)
        .toBe(0);
    }

    /** Fills its new indices from the owners, or from events only if there are none. */
    async function start(projectionVersion: number, owners?: Partial<Config>) {
      const name = `three_owners_${projectionVersion}`;
      const app = await createApp(
        {
          ...tester.getGatewayConfig(),
          projectionVersion,
          opensearchIndex: tester.search.index(`wallpapers_${name}`),
          opensearchProfileIndex: tester.search.index(`profiles_${name}`),
          opensearchAssetColorsIndex: tester.search.index(`asset-colors_${name}`),
          opensearchAssetCapabilitiesIndex: tester.search.index(`asset-capabilities_${name}`),
          backfillServiceToken: Redacted.make(token),
          operatorToken: Redacted.make(operatorToken),
          ...owners,
        },
        { logger: false, enableOtel: false, ...(owners ? {} : { backfills: [] }) }
      );
      closing.push(() => app.close());
      async function pages(arguments_: string, fields: string) {
        const nodes: Array<{ wallpaperId: string; updatedAt?: string }> = [];
        let after = '';
        do {
          const response = await app.inject({
            method: 'POST',
            url: '/graphql',
            payload: {
              query: `{ searchWallpapers(${arguments_}, first: 50${after}) {
              edges { node { ${fields} } } pageInfo { hasNextPage endCursor }
            } }`,
            },
          });
          const { edges, pageInfo } = response.json().data.searchWallpapers;
          nodes.push(...edges.map(({ node }: { node: (typeof nodes)[number] }) => node));
          after = pageInfo.hasNextPage ? `, after: "${pageInfo.endCursor}"` : '';
        } while (after);
        return nodes.sort((left, right) => (left.wallpaperId < right.wallpaperId ? -1 : 1));
      }
      const operate = async (method: 'GET' | 'POST', path = '') => {
        const response = await app.inject({
          method,
          url: `/internal/backfills${path}`,
          headers: { authorization: `Bearer ${operatorToken}` },
        });
        return response.json();
      };
      return {
        status: async () => (await app.inject({ url: '/ready' })).statusCode,
        operate,
        run: async (source: string) => {
          const states: Array<{
            source: string;
            state?: string;
            startedAt?: string;
          }> = (await operate('GET')).backfills;
          return states.find((state) => state.source === source);
        },
        /** Everything a visitor can see, with the Wallpapers that have colors apart. */
        catalogue: async () => ({
          listed: await pages(
            `filter: { profileId: "${contributor}" }`,
            'wallpaperId profileId uploadedAt updatedAt asset { id capabilities { kind format } }'
          ),
          colored: await pages('sort: { color: { targets: [{ name: RED }] } }', 'wallpaperId'),
        }),
      };
    }

    type Catalogue = Awaited<ReturnType<Awaited<ReturnType<typeof start>>['catalogue']>>;
    /** Backfilled colors carry the time of their measurement, which is later than that of their event. */
    function expectSame(actual: Catalogue, live: Catalogue, message: string) {
      const listed = live.listed.map((wallpaper) => ({
        ...wallpaper,
        updatedAt: expect.any(String),
      }));
      expect(actual, message).toEqual({ ...live, listed });
      const earlier = live.listed.filter(
        ({ updatedAt = '' }, index) => (actual.listed[index]?.updatedAt ?? '') < updatedAt
      );
      expect(earlier, `${message} with an earlier update`).toEqual([]);
    }

    /** A new version whose owners answer at once, but whose answers wait for `deliver`. */
    async function startNew(projectionVersion: number) {
      const networks = {
        wallpapers: await slowNetwork(wallpapers.url),
        'asset-capabilities': await slowNetwork(assets.url),
        'asset-colors': await slowNetwork(colors.url),
      };
      for (const network of Object.values(networks)) {
        closing.push(network.close);
        closing.push(async () => network.deliver());
      }
      const profiles = await serveEmptyOwners();
      closing.push(profiles.close);
      const gateway = await start(projectionVersion, {
        userServiceUrl: profiles.origin,
        wallpaperServiceUrl: networks.wallpapers.origin,
        assetPrivateUrl: networks['asset-capabilities'].origin,
        colorExtractorServiceUrl: networks['asset-colors'].origin,
      });
      return { ...gateway, networks };
    }

    it('matches the live version and restores nothing on a rollback', async () => {
      const manager = await (await tester.nats.getConnection()).jetstreamManager();
      const purge = async () => {
        for (const stream of ['WALLPAPER', 'ASSET']) await manager.streams.purge(stream);
      };
      await fillFirstPages();
      await purge();
      const old = await start(1);
      await expect.poll(old.status, waiting).toBe(200);
      const contributed = await contribute(2);
      await assets.inspect();
      // Asset announces these again while the backfills are under way.
      contributed.push(...(await contribute(3)));
      contributed.sort((left, right) => (left.wallpaperId < right.wallpaperId ? -1 : 1));
      // Every owner has the first one or its Asset on its first page.
      const [removed, erased, assetOnly, ...kept] = contributed;
      if (!erased || !removed || !assetOnly) throw new Error('Expected the Wallpapers');
      // Long before the new version: one deletion, and one Asset whose Wallpaper still exists.
      await wallpapers.delete(erased.wallpaperId);
      await assets.delete(erased.assetId);
      await assets.delete(assetOnly.assetId);
      await handled(1);
      await purge();

      const canary = await startNew(2);
      // The new version has asked every owner for its first page before anything below happens.
      for (const network of Object.values(canary.networks))
        await expect.poll(network.answers, waiting).toBe(1);
      const [appeared] = await contribute(1);
      if (!appeared) throw new Error('Expected the new Wallpaper');
      await assets.inspect();
      await wallpapers.delete(removed.wallpaperId);
      await assets.delete(removed.assetId);
      await handled(2);

      const expected = await old.catalogue();
      const live = [...kept, appeared].map(({ wallpaperId }) => ({ wallpaperId }));
      expect(expected.colored).toEqual(
        live.sort((a, b) => (a.wallpaperId < b.wallpaperId ? -1 : 1))
      );
      expect(expected.listed.map(({ wallpaperId }) => ({ wallpaperId }))).toEqual(expected.colored);
      for (const source of order) {
        expect(await canary.status(), `before ${source}`).toBe(503);
        canary.networks[source].deliver();
        await expect.poll(() => canary.run(source), waiting).toMatchObject({ state: 'completed' });
        const stale = backfillPageSchema.parse(
          JSON.parse(canary.networks[source].late() ?? 'null')
        );
        expect(
          stale.entities.map(({ id }) => id),
          `the ${source} page read before the deletion`
        ).toContain(source === 'wallpapers' ? removed.wallpaperId : removed.assetId);
        expect(stale.nextCursor, 'another page follows').toBeDefined();
      }
      await expect.poll(canary.status, waiting).toBe(200);
      expectSame(await canary.catalogue(), expected, 'after the backfills');

      // A repeated run reads the owners again, and traffic can go back to the old version.
      const [late] = kept;
      if (!late) throw new Error('Expected a remaining Wallpaper');
      await wallpapers.delete(late.wallpaperId);
      await handled(2);
      for (const source of sources) {
        const before = (await canary.run(source))?.startedAt;
        await canary.operate('POST', `/${source}`);
        await expect
          .poll(async () => {
            const run = await canary.run(source);
            return run?.startedAt !== before && run?.state;
          }, waiting)
          .toBe('completed');
      }
      const after = await old.catalogue();
      expect(after.listed).toEqual(
        expected.listed.filter(({ wallpaperId }) => wallpaperId !== late.wallpaperId)
      );
      expectSame(await canary.catalogue(), after, 'after a repeated run');
      expect(await old.status()).toBe(200);
    }, 180_000);
  }
);
