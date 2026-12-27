import type { Client } from '@opensearch-project/opensearch';
import { backfillPageSchema } from '@wallpaperdb/backfill';
import {
  createDefaultTesterBuilder,
  DockerTesterBuilder,
  PostgresTesterBuilder,
} from '@wallpaperdb/test-utils';
import { Redacted } from 'effect';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { gatewayDsl } from '../dsl/gateway.js';
import { openSearchDsl } from '../dsl/opensearch.js';
import type { GatewayInstanceDsl } from '../dsl/protocols/gateway-protocol.js';
import { startColorExtractor } from '../helpers/color-extractor-application.js';
import { serveEmptyOwners } from '../helpers/empty-owners.js';
import { slowNetwork } from '../helpers/slow-network.js';
import { serviceCompositionTests } from '../helpers/tags.js';

const contributor = 'user_contributor';
const waiting = { timeout: 30_000 };
const PostgresTester = createDefaultTesterBuilder()
  .with(DockerTesterBuilder)
  .with(PostgresTesterBuilder)
  .build();

describe('Gateway filling a new index with colors', serviceCompositionTests, () => {
  const stack = gatewayDsl.withRealAdapters({ app: false });
  const database = new PostgresTester().withPostgres();
  let client: Client;
  let owner: Awaited<ReturnType<typeof startColorExtractor>>;

  beforeAll(async () => {
    await Promise.all([stack.setup(), database.setup()]);
    client = stack.searchClient();
    owner = await startColorExtractor({
      databaseUrl: database.postgres.config.connectionStrings.fromHost,
      natsUrl: stack.nats.config.endpoints.fromHost,
      token: gatewayDsl.backfillToken,
    });
  }, openSearchDsl.setupTimeout);

  afterAll(async () => {
    await owner?.stop();
    await client?.close();
    await Promise.all([database.destroy(), stack.destroy()]);
  });

  const measured = (name: string, image: 'red' | 'dark-red' = 'red') => ({
    assetId: `asset-${name}`,
    sourceId: `source-${name}`,
    image,
  });

  const publishWallpaper = (name: string) =>
    stack.publishDeliverableWallpaper({
      wallpaperId: name,
      profileId: contributor,
      assetId: `asset-${name}`,
      sourceId: `source-${name}`,
      version: 1,
    });

  const deleteWallpaper = (name: string) =>
    stack.deleteWallpaper({ wallpaperId: name, assetId: `asset-${name}`, version: 2 });

  /** The Wallpapers with known colors, the reddest first. */
  async function byRed(gateway: GatewayInstanceDsl): Promise<string[]> {
    const response = await gateway.query(`{ searchWallpapers(
      filter: { profileId: "${contributor}" }
      sort: { color: { targets: [{ color: "#FF0000" }] } }
      first: 50
    ) { edges { node { wallpaperId } } } }`);
    return response.body.data.searchWallpapers.edges.map(
      ({ node }: { node: { wallpaperId: string } }) => node.wallpaperId
    );
  }

  it('matches Color Extractor after colors changed, appeared and ended behind a stale page', async () => {
    const manager = await (await stack.nats.getConnection()).jetstreamManager();
    // Gateway reads 100 Assets a page: `a…` fills the first one, `z…` is on the second.
    const fillers = Array.from({ length: 100 }, (_, index) => `m-${index}`);
    const early = ['a-deleted', 'a-kept', 'a-late', 'a-remeasured', 'a-unknown'];
    await owner.measure([...early, ...fillers, 'z-kept'].map((name) => measured(name)));
    // The events have expired: only Color Extractor still knows these colors.
    await manager.streams.purge('WALLPAPER');
    for (const name of ['a-deleted', 'a-kept', 'a-remeasured', 'z-kept']) {
      await publishWallpaper(name);
    }

    const network = await slowNetwork(owner.url);
    const others = await serveEmptyOwners();
    const config = { ...stack.getGatewayConfig(), projectionVersion: 2 };
    const gateway = await stack.startGateway({
      ...config,
      userServiceUrl: others.origin,
      wallpaperServiceUrl: others.origin,
      colorExtractorServiceUrl: network.origin,
      assetPrivateUrl: others.origin,
      backfillServiceToken: Redacted.make(gatewayDsl.backfillToken),
    });
    try {
      await expect.poll(network.answers, waiting).toBe(1);
      await stack.publishAssetColors({
        assetId: 'asset-a-remeasured',
        sourceId: 'source-a-remeasured',
        colorName: 'dark-red',
        revision: 2,
        eventId: 'wallpaper.colors.extracted-remeasured',
      });
      await owner.measure([measured('b-appeared')]);
      await publishWallpaper('b-appeared');
      await deleteWallpaper('a-deleted');
      await deleteWallpaper('a-unknown');
      await stack.waitForStreamsDrained(['WALLPAPER', 'ASSET'], waiting.timeout);
      expect(await byRed(gateway)).toEqual(['b-appeared', 'a-remeasured']);
      expect((await gateway.ready()).statusCode).toBe(503);

      network.deliver();
      await gateway.expectEventuallyReady(waiting.timeout);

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
