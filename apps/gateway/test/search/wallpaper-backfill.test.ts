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
import { serveEmptyOwners } from '../helpers/empty-owners.js';
import { slowNetwork } from '../helpers/slow-network.js';
import { serviceCompositionTests } from '../helpers/tags.js';
import { startWallpaperApplication } from '../helpers/wallpaper-application.js';

const contributor = 'user_contributor';
const waiting = { timeout: 30_000 };
const PostgresTester = createDefaultTesterBuilder()
  .with(DockerTesterBuilder)
  .with(PostgresTesterBuilder)
  .build();

describe('Gateway filling a new Wallpaper index from Wallpaper', serviceCompositionTests, () => {
  const stack = gatewayDsl.withRealAdapters({ app: false });
  const database = new PostgresTester().withPostgres();
  let owner: Awaited<ReturnType<typeof startWallpaperApplication>>;

  beforeAll(async () => {
    await Promise.all([stack.setup(), database.setup()]);
    owner = await startWallpaperApplication({
      databaseUrl: database.postgres.config.connectionStrings.fromHost,
      natsUrl: stack.nats.config.endpoints.fromHost,
      token: gatewayDsl.backfillToken,
    });
  }, openSearchDsl.setupTimeout);

  afterAll(async () => {
    await owner?.stop();
    await Promise.all([database.destroy(), stack.destroy()]);
  });

  /** The Assets among these that have color records. */
  async function colored(...assetIds: string[]) {
    const client = stack.searchClient();
    try {
      await client.indices.refresh({ index: stack.search.options.assetColorsIndex });
      const { body } = await client.search({
        index: stack.search.options.assetColorsIndex,
        body: { query: { terms: { assetId: assetIds } } },
      });
      return body.hits.hits.map((hit: { _source?: { assetId?: string } }) => hit._source?.assetId);
    } finally {
      await client.close();
    }
  }

  async function listed(gateway: GatewayInstanceDsl) {
    const found: Array<{ wallpaperId: string; uploadedAt: string }> = [];
    let after = '';
    do {
      const response =
        await gateway.query(`{ searchWallpapers(filter: { profileId: "${contributor}" }, first: 50${after}) {
        edges { node { wallpaperId uploadedAt } } pageInfo { hasNextPage endCursor }
      } }`);
      const { edges, pageInfo } = response.body.data.searchWallpapers;
      found.push(...edges.map(({ node }: { node: (typeof found)[number] }) => node));
      after = pageInfo.hasNextPage ? `, after: "${pageInfo.endCursor}"` : '';
    } while (after);
    return found;
  }

  const byId = (left: { wallpaperId: string }, right: { wallpaperId: string }) =>
    left.wallpaperId < right.wallpaperId ? -1 : 1;

  it('matches Wallpaper after Wallpapers appeared and were deleted behind a stale page', async () => {
    const manager = await (await stack.nats.getConnection()).jetstreamManager();
    const existing = (await owner.publish(contributor, 120)).sort(byId);
    // The events have expired: only Wallpaper still knows these Wallpapers.
    await manager.streams.purge('WALLPAPER');

    // On the first page, in the order in which Wallpaper serves them.
    const [removed, assetRemoved, undelivered, ...kept] = existing;
    const [measured] = kept;
    if (!removed || !assetRemoved || !undelivered || !measured) {
      throw new Error('Expected the Wallpapers');
    }
    for (const { assetId } of [removed, assetRemoved, ...kept]) {
      await stack.publishCapabilities({ assetId, revision: '1' });
    }
    const measuredAssets = [removed, assetRemoved, measured].map(({ assetId }) => assetId);
    for (const assetId of measuredAssets) {
      await stack.publishAssetColors({ assetId, sourceId: 'source' });
    }

    const network = await slowNetwork(owner.url);
    const others = await serveEmptyOwners();
    const gateway = await stack.startGateway({
      ...stack.getGatewayConfig(),
      projectionVersion: 2,
      userServiceUrl: others.origin,
      colorExtractorServiceUrl: others.origin,
      wallpaperServiceUrl: network.origin,
      assetPrivateUrl: others.origin,
      backfillServiceToken: Redacted.make(gatewayDsl.backfillToken),
    });
    try {
      await expect.poll(network.answers, waiting).toBe(1);
      const [appeared] = await owner.publish(contributor, 1);
      if (!appeared) throw new Error('Expected the new Wallpaper');
      await stack.publishCapabilities({ assetId: appeared.assetId, revision: '1' });
      await owner.delete(removed.wallpaperId);
      await owner.delete(assetRemoved.wallpaperId);
      await stack.publishCapabilities({
        assetId: assetRemoved.assetId,
        revision: '2',
        terminal: true,
      });
      await stack.waitForStreamsDrained(['WALLPAPER', 'ASSET'], waiting.timeout);
      expect((await gateway.ready()).statusCode).toBe(503);

      network.deliver();
      await gateway.expectEventuallyReady(waiting.timeout);

      // Gateway may read a page again, so the number of reads is not fixed.
      const stale = backfillPageSchema.parse(JSON.parse(network.late() ?? 'null'));
      expect(
        stale.entities.map(({ id }) => id),
        'the page read before the deletions'
      ).toEqual(expect.arrayContaining([removed.wallpaperId, assetRemoved.wallpaperId]));
      expect(stale.nextCursor, 'another page follows').toBeDefined();
      expect(await colored(...measuredAssets), 'color records').toEqual([measured.assetId]);

      const expected = (wallpapers: typeof existing) =>
        wallpapers
          .map(({ wallpaperId, publishedAt }) => ({ wallpaperId, uploadedAt: publishedAt }))
          .sort(byId);
      expect((await listed(gateway)).sort(byId)).toEqual(expected([...kept, appeared]));

      await stack.publishCapabilities({ assetId: undelivered.assetId, revision: '1' });
      await expect
        .poll(async () => (await listed(gateway)).sort(byId), waiting)
        .toEqual(expected([...kept, appeared, undelivered]));
    } finally {
      network.deliver();
      await gateway.close();
      await Promise.all([network.close(), others.close()]);
    }
  });
});
