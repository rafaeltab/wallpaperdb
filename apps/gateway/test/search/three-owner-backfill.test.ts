import { registerBackfillRoute } from '@wallpaperdb/backfill';
import {
  createDefaultTesterBuilder,
  DockerTesterBuilder,
  PostgresTesterBuilder,
} from '@wallpaperdb/test-utils';
import { Redacted } from 'effect';
import Fastify from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  wallpaperAssetCollection,
  wallpaperCollection,
} from '../../src/adapters/backfill-sources/index.js';
import { type CatalogueBackfill, createApp } from '../../src/app.js';
import { startAssetApplication } from '../helpers/asset-application.js';
import { measuredAsset } from '../helpers/colors.js';
import { slowNetwork } from '../helpers/slow-network.js';
import { serviceCompositionTests } from '../helpers/tags.js';
import { startWallpaperApplication } from '../helpers/wallpaper-application.js';
import { searchSetupTimeout } from '../search-fixture.js';
import { createGatewayTester } from '../setup.js';

const token = 'gateway-backfill-token-of-more-than-32-characters';
const operatorToken = 'gateway-operator-token-of-more-than-32-characters';
const contributor = 'user_contributor';
const waiting = { timeout: 60_000, interval: 100 };
const sources = ['wallpapers', 'wallpaper-assets', 'colors'] as const;
/** Every order of the writes is covered against the store itself. */
const orders = [sources, [...sources].reverse()];
const PostgresTester = createDefaultTesterBuilder()
  .with(DockerTesterBuilder)
  .with(PostgresTesterBuilder)
  .build();

describe('Gateway filling new Wallpaper indices from three owners', serviceCompositionTests, () => {
  const tester = createGatewayTester({ app: false });
  const databases = [
    new PostgresTester().withPostgres(),
    new PostgresTester().withPostgres(),
  ] as const;
  const measured = new Map<string, string>();
  const closing: Array<() => Promise<unknown>> = [];
  let wallpapers: Awaited<ReturnType<typeof startWallpaperApplication>>;
  let assets: Awaited<ReturnType<typeof startAssetApplication>>;
  let colorsUrl: string;
  beforeAll(async () => {
    await Promise.all([tester.setup(), ...databases.map((database) => database.setup())]);
    const [forWallpapers, forAssets] = databases.map((database) => ({
      databaseUrl: database.postgres.config.connectionStrings.fromHost,
      natsUrl: tester.nats.config.endpoints.fromHost,
      token,
    }));
    if (!forWallpapers || !forAssets) throw new Error('Expected both databases');
    wallpapers = await startWallpaperApplication(forWallpapers);
    closing.push(wallpapers.stop);
    assets = await startAssetApplication(forAssets);
    closing.push(assets.stop);
    // Color Extractor, reduced to a backfill route over the measurements below.
    const colors = Fastify();
    registerBackfillRoute(colors, {
      collection: 'colors',
      token,
      read: async ({ after = '', limit }) => {
        const left = [...measured.keys()].filter((assetId) => assetId > after).sort();
        const page = left.slice(0, limit);
        return {
          entities: page.map((id) => ({ id, revision: 1, snapshot: measured.get(id) })),
          nextCursor: left.length > limit ? page.at(-1) : undefined,
        };
      },
    });
    colorsUrl = await colors.listen({ port: 0, host: '127.0.0.1' });
    closing.push(() => colors.close());
  }, searchSetupTimeout);
  afterAll(async () => {
    for (const close of closing.reverse()) await close();
    await Promise.all([...databases.map((database) => database.destroy()), tester.destroy()]);
  });

  /** Publishes Wallpapers whose Assets are accepted and measured. */
  async function contribute(count: number) {
    const published = await wallpapers.publish(contributor, count);
    await assets.accept(published.map(({ assetId }) => assetId));
    const js = await tester.nats.getJsClient();
    for (const { assetId, initialAnalysisSourceId: sourceId } of published) {
      measured.set(assetId, sourceId);
      const { occurrence, descriptor, provenance, revision } = measuredAsset(assetId, sourceId);
      await js.publish(
        'wallpaper.colors.extracted',
        JSON.stringify({
          specversion: '1.0',
          source: 'https://wallpaperdb/color-extractor',
          id: `colors-${assetId}`,
          type: 'wallpaper.colors.extracted',
          time: occurrence.occurredAt,
          datacontenttype: 'application/json',
          data: {
            schemaVersion: 2,
            assetId,
            sourceId,
            revision,
            measurements: descriptor,
            provenance,
          },
        })
      );
    }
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

  async function start(projectionVersion: number, backfills: readonly CatalogueBackfill[]) {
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
      },
      { logger: false, enableOtel: false, backfills }
    );
    closing.push(() => app.close());
    async function pages(arguments_: string, fields: string) {
      const nodes: Array<{ wallpaperId: string }> = [];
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
          pages?: number;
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

  /** A new version whose owners answer at once, but whose answers wait for `deliver`. */
  async function startNew(projectionVersion: number) {
    const networks = {
      wallpapers: await slowNetwork(wallpapers.url),
      'wallpaper-assets': await slowNetwork(assets.url),
      colors: await slowNetwork(colorsUrl),
    };
    for (const network of Object.values(networks)) {
      closing.push(network.close);
      closing.push(async () => network.deliver());
    }
    const gateway = await start(projectionVersion, [
      { index: 'wallpapers', ...wallpaperCollection(networks.wallpapers.origin) },
      { index: 'wallpapers', ...wallpaperAssetCollection(networks['wallpaper-assets'].origin) },
      {
        index: 'wallpapers',
        collection: 'colors',
        origin: networks.colors.origin,
        toChange: ({ id, snapshot }) => measuredAsset(id, String(snapshot)),
      },
    ]);
    return { ...gateway, networks };
  }

  it('matches the live version whatever backfill completes first, and restores nothing on a rollback', async () => {
    const manager = await (await tester.nats.getConnection()).jetstreamManager();
    const old = await start(1, []);
    await expect.poll(old.status, waiting).toBe(200);
    const contributed = await contribute(105);
    const [erased, removed, assetOnly, ...kept] = contributed.sort((left, right) =>
      left.wallpaperId < right.wallpaperId ? -1 : 1
    );
    if (!erased || !removed || !assetOnly) throw new Error('Expected the Wallpapers');
    // Long before the new versions: one deletion, and one Asset whose Wallpaper still exists.
    await wallpapers.delete(erased.wallpaperId);
    await assets.delete(erased.assetId);
    await assets.delete(assetOnly.assetId);
    await handled(1);
    for (const stream of ['WALLPAPER', 'ASSET']) await manager.streams.purge(stream);

    const versions = await Promise.all(
      orders.map(async (order, index) => ({ order, gateway: await startNew(index + 2) }))
    );
    // Every new version has asked every owner for its first page before anything below happens.
    for (const { gateway } of versions)
      for (const network of Object.values(gateway.networks))
        await expect.poll(network.answers, waiting).toBe(1);
    const [appeared] = await contribute(1);
    if (!appeared) throw new Error('Expected the new Wallpaper');
    await assets.inspect();
    await wallpapers.delete(removed.wallpaperId);
    await assets.delete(removed.assetId);
    await handled(1 + versions.length);

    const expected = await old.catalogue();
    const live = [...kept, appeared].map(({ wallpaperId }) => ({ wallpaperId }));
    expect(expected.colored).toEqual(live.sort((a, b) => (a.wallpaperId < b.wallpaperId ? -1 : 1)));
    expect(expected.listed.map(({ wallpaperId }) => ({ wallpaperId }))).toEqual(expected.colored);
    await Promise.all(
      versions.map(async ({ order, gateway }) => {
        for (const source of order) {
          expect(await gateway.status(), `${order} before ${source}`).toBe(503);
          gateway.networks[source].deliver();
          await expect
            .poll(() => gateway.run(source), waiting)
            .toMatchObject({ state: 'completed', pages: 2 });
        }
        await expect.poll(gateway.status, waiting).toBe(200);
      })
    );
    for (const { order, gateway } of versions)
      expect(await gateway.catalogue(), order.join()).toEqual(expected);

    // A repeated run reads the owners again, and traffic can go back to the old version.
    const [canary] = versions;
    if (!canary) throw new Error('Expected a new version');
    const [late] = kept;
    if (!late) throw new Error('Expected a remaining Wallpaper');
    await wallpapers.delete(late.wallpaperId);
    await handled(1 + versions.length);
    for (const source of sources) {
      const before = (await canary.gateway.run(source))?.startedAt;
      await canary.gateway.operate('POST', `/${source}`);
      await expect
        .poll(async () => {
          const run = await canary.gateway.run(source);
          return run?.startedAt !== before && run?.state;
        }, waiting)
        .toBe('completed');
    }
    const after = await old.catalogue();
    expect(after.listed).toEqual(
      expected.listed.filter(({ wallpaperId }) => wallpaperId !== late.wallpaperId)
    );
    expect(await canary.gateway.catalogue()).toEqual(after);
    expect(await old.status()).toBe(200);
  }, 240_000);
});
