import { Client } from '@opensearch-project/opensearch';
import { backfillPageSchema } from '@wallpaperdb/backfill';
import {
  createDefaultTesterBuilder,
  DockerTesterBuilder,
  PostgresTesterBuilder,
} from '@wallpaperdb/test-utils';
import { Redacted } from 'effect';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app.js';
import { originalOnly } from '../helpers/capabilities.js';
import { startColorExtractor } from '../helpers/color-extractor-application.js';
import { measuredAsset } from '../helpers/colors.js';
import { serveEmptyOwners } from '../helpers/empty-owners.js';
import { slowNetwork } from '../helpers/slow-network.js';
import { serviceCompositionTests } from '../helpers/tags.js';
import { searchSetupTimeout } from '../search-fixture.js';
import { createGatewayTester } from '../setup.js';

const token = 'gateway-backfill-token-of-more-than-32-characters';
const contributor = 'user_contributor';
const waiting = { timeout: 30_000 };
const PostgresTester = createDefaultTesterBuilder()
  .with(DockerTesterBuilder)
  .with(PostgresTesterBuilder)
  .build();

describe('Gateway filling a new index with colors', serviceCompositionTests, () => {
  const tester = createGatewayTester({ app: false });
  const database = new PostgresTester().withPostgres();
  let client: Client;
  let owner: Awaited<ReturnType<typeof startColorExtractor>>;
  beforeAll(async () => {
    await Promise.all([tester.setup(), database.setup()]);
    client = new Client({ node: tester.search.options.url });
    owner = await startColorExtractor({
      databaseUrl: database.postgres.config.connectionStrings.fromHost,
      natsUrl: tester.nats.config.endpoints.fromHost,
      token,
    });
  }, searchSetupTimeout);
  afterAll(async () => {
    await owner?.stop();
    await client?.close();
    await Promise.all([database.destroy(), tester.destroy()]);
  });

  const measured = (name: string, image: 'red' | 'dark-red' = 'red') => ({
    assetId: `asset-${name}`,
    sourceId: `source-${name}`,
    image,
  });
  async function publish(service: string, type: string, id: string, data: object) {
    await (await tester.nats.getJsClient()).publish(
      type,
      JSON.stringify({
        specversion: '1.0',
        source: `https://wallpaperdb/${service}`,
        id: `${type}-${id}`,
        type,
        time: '2026-09-15T12:00:00.000Z',
        datacontenttype: 'application/json',
        data,
      })
    );
  }
  /** Announces a deliverable Wallpaper of the Asset with the same name. */
  async function publishWallpaper(name: string) {
    const { assetId, sourceId } = measured(name);
    await publish('asset', 'asset.capabilities', name, {
      assetId,
      revision: '1',
      terminal: false,
      ...originalOnly,
    });
    await publish('wallpaper', 'wallpaper.published', name, {
      wallpaperId: name,
      contributorId: contributor,
      assetId,
      firstSourceId: sourceId,
      initialAnalysisSourceId: sourceId,
      version: 1,
    });
  }
  const deleteWallpaper = (name: string) =>
    publish('wallpaper', 'wallpaper.deleted', name, {
      wallpaperId: name,
      assetId: `asset-${name}`,
      version: 2,
    });
  /** The Wallpapers with known colors, the reddest first. */
  async function byRed(gateway: FastifyInstance): Promise<string[]> {
    const response = await gateway.inject({
      method: 'POST',
      url: '/graphql',
      payload: {
        query: `{ searchWallpapers(
          filter: { profileId: "${contributor}" }
          sort: { color: { targets: [{ color: "#FF0000" }] } }
          first: 50
        ) { edges { node { wallpaperId } } } }`,
      },
    });
    return response
      .json()
      .data.searchWallpapers.edges.map(
        ({ node }: { node: { wallpaperId: string } }) => node.wallpaperId
      );
  }

  it('matches Color Extractor after colors changed, appeared and ended behind a stale page', async () => {
    const manager = await (await tester.nats.getConnection()).jetstreamManager();
    // Gateway reads 100 Assets a page: `a…` fills the first one, `z…` is on the second.
    const fillers = Array.from({ length: 100 }, (_, index) => `m-${index}`);
    const early = ['a-deleted', 'a-kept', 'a-late', 'a-remeasured', 'a-unknown'];
    await owner.measure([...early, ...fillers, 'z-kept'].map((name) => measured(name)));
    // The events have expired: only Color Extractor still knows these colors.
    await manager.streams.purge('WALLPAPER');
    for (const name of ['a-deleted', 'a-kept', 'a-remeasured', 'z-kept'])
      await publishWallpaper(name);

    const network = await slowNetwork(owner.url);
    const others = await serveEmptyOwners();
    const config = { ...tester.getGatewayConfig(), projectionVersion: 2 };
    const gateway = await createApp(
      {
        ...config,
        userServiceUrl: others.origin,
        wallpaperServiceUrl: others.origin,
        colorExtractorServiceUrl: network.origin,
        assetPrivateUrl: others.origin,
        backfillServiceToken: Redacted.make(token),
      },
      { logger: false, enableOtel: false }
    );
    try {
      await expect.poll(network.answers, waiting).toBe(1);
      const { assetId, sourceId, descriptor, provenance } = measuredAsset(
        'asset-a-remeasured',
        'source-a-remeasured',
        undefined,
        'dark-red'
      );
      await publish('color-extractor', 'wallpaper.colors.extracted', 'remeasured', {
        schemaVersion: 2,
        assetId,
        sourceId,
        revision: 2,
        provenance,
        measurements: descriptor,
      });
      await owner.measure([measured('b-appeared')]);
      await publishWallpaper('b-appeared');
      await deleteWallpaper('a-deleted');
      await deleteWallpaper('a-unknown');
      await expect
        .poll(async () => {
          const consumers = await Promise.all(
            ['WALLPAPER', 'ASSET'].map((stream) => manager.consumers.list(stream).next())
          );
          return consumers
            .flat()
            .reduce((sum, info) => sum + info.num_pending + info.num_ack_pending, 0);
        }, waiting)
        .toBe(0);
      expect(await byRed(gateway)).toEqual(['b-appeared', 'a-remeasured']);
      expect((await gateway.inject({ url: '/ready' })).statusCode).toBe(503);

      network.deliver();
      await expect
        .poll(async () => (await gateway.inject({ url: '/ready' })).statusCode, waiting)
        .toBe(200);

      // Gateway may read a page again, so the number of reads is not fixed.
      const stale = backfillPageSchema.parse(JSON.parse(network.late() ?? 'null'));
      expect(
        stale.entities.map(({ id }) => id),
        'the page read before the deletions'
      ).toEqual(expect.arrayContaining(['asset-a-deleted', 'asset-a-unknown']));
      expect(stale.nextCursor, 'another page follows').toBeDefined();
      expect(await byRed(gateway)).toEqual(['a-kept', 'b-appeared', 'z-kept', 'a-remeasured']);
      await client.indices.refresh({ index: config.opensearchAssetColorsIndex });
      const { body } = await client.count({
        index: config.opensearchAssetColorsIndex,
        body: { query: { terms: { assetId: ['asset-a-deleted', 'asset-a-unknown'] } } },
      });
      expect(body.count, 'colors of deleted Wallpapers').toBe(0);

      await publishWallpaper('a-late');
      await expect
        .poll(() => byRed(gateway), waiting)
        .toEqual(['a-kept', 'a-late', 'b-appeared', 'z-kept', 'a-remeasured']);
    } finally {
      network.deliver();
      await gateway.close();
      await Promise.all([network.close(), others.close()]);
    }
  });
});
