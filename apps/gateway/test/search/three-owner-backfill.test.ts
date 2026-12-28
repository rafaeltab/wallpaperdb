import { backfillPageSchema } from '@wallpaperdb/backfill';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Config } from '../../src/config.js';
import { gatewayDsl } from '../dsl/index.js';
import {
  serveEmptyOwners,
  slowNetwork,
  startAssetApplication,
  startColorExtractor,
  startWallpaperApplication,
} from '../dsl/protocols/owner-applications.js';
import { serviceCompositionTests } from '../tags.js';

const contributor = 'user_contributor';
const waiting = { timeout: 60_000, interval: 100 };
const sources = ['wallpapers', 'asset-capabilities', 'asset-colors'] as const;
/** Every order of the writes is covered against the store itself. */
const orders = [sources, [...sources].reverse()];

// One order at a time: several new versions writing at once exhaust the shared OpenSearch server.
describe.each(orders)(
  'Gateway filling a new Wallpaper index in the order %s, %s, %s',
  serviceCompositionTests,
  (...order) => {
    const stack = gatewayDsl.withRealStack({ app: false });
    const closing: Array<() => Promise<unknown>> = [];
    let wallpapers: Awaited<ReturnType<typeof startWallpaperApplication>>;
    let assets: Awaited<ReturnType<typeof startAssetApplication>>;
    let colors: Awaited<ReturnType<typeof startColorExtractor>>;

    beforeAll(async () => {
      const unwrap = <T>(result: PromiseSettledResult<T>): T => {
        if (result.status === 'rejected') throw result.reason;
        return result.value;
      };
      const setup = await Promise.allSettled([
        gatewayDsl.createDatabase(),
        gatewayDsl.createDatabase(),
        gatewayDsl.createDatabase(),
        stack.setup(),
      ]);
      for (const result of setup) if (result.status === 'rejected') throw result.reason;
      const [forWallpapers, forAssets, forColors] = [
        unwrap(setup[0]),
        unwrap(setup[1]),
        unwrap(setup[2]),
      ];
      const natsUrl = stack.nats.config.endpoints.fromHost;
      const token = gatewayDsl.backfillToken;
      const closedLater = async <T extends { stop(): Promise<unknown> }>(starting: Promise<T>) => {
        const owner = await starting;
        closing.push(owner.stop);
        return owner;
      };
      const started = await Promise.allSettled([
        closedLater(startWallpaperApplication({ databaseUrl: forWallpapers, natsUrl, token })),
        closedLater(startAssetApplication({ databaseUrl: forAssets, natsUrl, token })),
        closedLater(startColorExtractor({ databaseUrl: forColors, natsUrl, token })),
      ]);
      for (const result of started) if (result.status === 'rejected') throw result.reason;
      [wallpapers, assets, colors] = [unwrap(started[0]), unwrap(started[1]), unwrap(started[2])];
    }, gatewayDsl.openSearch.setupTimeout);

    afterAll(async () => {
      const errors: unknown[] = [];
      for (const close of closing.reverse()) {
        try {
          await close();
        } catch (error) {
          errors.push(error);
        }
      }
      try {
        await stack.destroy();
      } catch (error) {
        errors.push(error);
      }
      if (errors.length > 0)
        throw new AggregateError(errors, 'Failed to tear down three-owner backfill stack');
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
      const manager = await (await stack.nats.getConnection()).jetstreamManager();
      const consumers = await manager.consumers.list('WALLPAPER').next();
      expect(consumers.filter(({ name }) => name.includes('deleted'))).toHaveLength(versions);
      await stack.waitForStreamsDrained(['WALLPAPER', 'ASSET'], waiting);
    }

    /** Fills its new indices from the owners, or from events only if there are none. */
    async function start(projectionVersion: number, owners?: Partial<Config>) {
      const gateway = await stack.startGateway(
        stack.versionConfig(projectionVersion, `three_owners_${projectionVersion}`, owners),
        owners ? {} : { backfills: [] }
      );
      const byId = <T extends { wallpaperId: string }>(items: readonly T[]) =>
        [...items].sort((left, right) => (left.wallpaperId < right.wallpaperId ? -1 : 1));
      const operate = async (method: 'GET' | 'POST', path = '') =>
        (await gateway.operateBackfills(method, path)).json();
      return {
        instance: gateway,
        operate,
        run: async (source: string) => {
          const states: Array<{ source: string; state?: string; startedAt?: string }> = (
            await operate('GET')
          ).backfills;
          return states.find((state) => state.source === source);
        },
        /** Everything a visitor can see, with the Wallpapers that have colors apart. */
        catalogue: async () => ({
          listed: byId(
            (await gateway.browseAllDetailedWallpapers({ profileId: contributor })).map(
              (wallpaper) => ({
                wallpaperId: wallpaper.wallpaperId,
                profileId: wallpaper.profileId,
                uploadedAt: wallpaper.uploadedAt,
                updatedAt: wallpaper.updatedAt,
                asset: {
                  id: wallpaper.asset.id,
                  capabilities: wallpaper.asset.capabilities.map(({ kind, format }) => ({
                    kind,
                    format,
                  })),
                },
              })
            )
          ),
          colored: byId(
            (await gateway.browseAllWallpapers({ color: { targets: [{ name: 'red' }] } })).map(
              ({ wallpaperId }) => ({ wallpaperId })
            )
          ),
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
      const manager = await (await stack.nats.getConnection()).jetstreamManager();
      const purge = async () => {
        for (const stream of ['WALLPAPER', 'ASSET']) await manager.streams.purge(stream);
      };
      await fillFirstPages();
      await purge();
      const old = await start(1);
      await old.instance.expectEventuallyReady(waiting.timeout, waiting.interval);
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
      for (const network of Object.values(canary.networks)) {
        await network.answers.waitFor(1, waiting.timeout);
      }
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
        await canary.instance.expectNotReady(undefined, `before ${source}`);
        canary.networks[source].deliver();
        await canary.instance.expectBackfillEventuallyCompleted(source, waiting);
        const stale = backfillPageSchema.parse(
          JSON.parse(canary.networks[source].late() ?? 'null')
        );
        expect(
          stale.entities.map(({ id }) => id),
          `the ${source} page read before the deletion`
        ).toContain(source === 'wallpapers' ? removed.wallpaperId : removed.assetId);
        expect(stale.nextCursor, 'another page follows').toBeDefined();
      }
      await canary.instance.expectEventuallyReady(waiting.timeout, waiting.interval);
      expectSame(await canary.catalogue(), expected, 'after the backfills');

      // A repeated run reads the owners again, and traffic can go back to the old version.
      const [late] = kept;
      if (!late) throw new Error('Expected a remaining Wallpaper');
      await wallpapers.delete(late.wallpaperId);
      await handled(2);
      for (const source of sources) {
        const before = (await canary.run(source))?.startedAt;
        await canary.operate('POST', `/${source}`);
        await canary.instance.expectBackfillEventuallyCompleted(source, {
          ...waiting,
          afterStartedAt: before,
        });
      }
      const after = await old.catalogue();
      expect(after.listed).toEqual(
        expected.listed.filter(({ wallpaperId }) => wallpaperId !== late.wallpaperId)
      );
      expectSame(await canary.catalogue(), after, 'after a repeated run');
      await old.instance.expectReady();
    }, 180_000);
  }
);
