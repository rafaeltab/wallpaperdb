import {
  createDefaultTesterBuilder,
  DockerTesterBuilder,
  PostgresTesterBuilder,
} from '@wallpaperdb/test-utils';
import type { AssetCapabilities } from '@wallpaperdb/events';
import { Redacted } from 'effect';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app.js';
import { nothing, originalOnly } from '../helpers/capabilities.js';
import { serveEmptyOwners } from '../helpers/empty-owners.js';
import { slowNetwork } from '../helpers/slow-network.js';
import { serviceCompositionTests } from '../helpers/tags.js';
import { startWallpaperApplication } from '../helpers/wallpaper-application.js';
import { searchSetupTimeout } from '../search-fixture.js';
import { createGatewayTester } from '../setup.js';

const token = 'gateway-backfill-token-of-more-than-32-characters';
const contributor = 'user_contributor';
const waiting = { timeout: 30_000 };
const PostgresTester = createDefaultTesterBuilder()
  .with(DockerTesterBuilder)
  .with(PostgresTesterBuilder)
  .build();

describe('Gateway filling a new Wallpaper index from Wallpaper', serviceCompositionTests, () => {
  const tester = createGatewayTester({ app: false });
  const database = new PostgresTester().withPostgres();
  let owner: Awaited<ReturnType<typeof startWallpaperApplication>>;
  beforeAll(async () => {
    await Promise.all([tester.setup(), database.setup()]);
    owner = await startWallpaperApplication({
      databaseUrl: database.postgres.config.connectionStrings.fromHost,
      natsUrl: tester.nats.config.endpoints.fromHost,
      token,
    });
  }, searchSetupTimeout);
  afterAll(async () => {
    await owner?.stop();
    await Promise.all([database.destroy(), tester.destroy()]);
  });

  async function announce(assetId: string, revision: string, terminal = false) {
    const data: AssetCapabilities = {
      assetId,
      revision,
      terminal,
      ...(terminal ? nothing : originalOnly),
    };
    await (await tester.nats.getJsClient()).publish(
      'asset.capabilities',
      JSON.stringify({
        specversion: '1.0',
        source: 'https://wallpaperdb/asset',
        id: `announced-${assetId}-${revision}`,
        type: 'asset.capabilities',
        time: '2026-09-15T12:00:00.000Z',
        datacontenttype: 'application/json',
        data,
      })
    );
  }
  async function listed(gateway: FastifyInstance) {
    const found: Array<{ wallpaperId: string; uploadedAt: string }> = [];
    let after = '';
    do {
      const response = await gateway.inject({
        method: 'POST',
        url: '/graphql',
        payload: {
          query: `{ searchWallpapers(filter: { profileId: "${contributor}" }, first: 50${after}) {
            edges { node { wallpaperId uploadedAt } } pageInfo { hasNextPage endCursor }
          } }`,
        },
      });
      const { edges, pageInfo } = response.json().data.searchWallpapers;
      found.push(...edges.map(({ node }: { node: (typeof found)[number] }) => node));
      after = pageInfo.hasNextPage ? `, after: "${pageInfo.endCursor}"` : '';
    } while (after);
    return found;
  }
  const byId = (left: { wallpaperId: string }, right: { wallpaperId: string }) =>
    left.wallpaperId < right.wallpaperId ? -1 : 1;

  it('matches Wallpaper after Wallpapers appeared and were deleted behind a stale page', async () => {
    const manager = await (await tester.nats.getConnection()).jetstreamManager();
    const existing = (await owner.publish(contributor, 120)).sort(byId);
    // The events have expired: only Wallpaper still knows these Wallpapers.
    await manager.streams.purge('WALLPAPER');
    // On the first page, in the order in which Wallpaper serves them.
    const [removed, assetRemoved, undelivered, ...kept] = existing;
    if (!removed || !assetRemoved || !undelivered) throw new Error('Expected the Wallpapers');
    for (const { assetId } of [removed, assetRemoved, ...kept]) await announce(assetId, '1');

    const network = await slowNetwork(owner.url);
    const user = await serveEmptyOwners();
    const gateway = await createApp(
      {
        ...tester.getGatewayConfig(),
        projectionVersion: 2,
        userServiceUrl: user.origin,
        wallpaperServiceUrl: network.origin,
        backfillServiceToken: Redacted.make(token),
      },
      { logger: false, enableOtel: false }
    );
    try {
      await expect.poll(network.answers, waiting).toBe(1);
      const [appeared] = await owner.publish(contributor, 1);
      if (!appeared) throw new Error('Expected the new Wallpaper');
      await announce(appeared.assetId, '1');
      await owner.delete(removed.wallpaperId);
      await owner.delete(assetRemoved.wallpaperId);
      await announce(assetRemoved.assetId, '2', true);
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
      expect((await gateway.inject({ url: '/ready' })).statusCode).toBe(503);

      network.deliver();
      await expect
        .poll(async () => (await gateway.inject({ url: '/ready' })).statusCode, waiting)
        .toBe(200);

      expect(network.answers(), 'pages').toBe(2);
      const expected = (wallpapers: typeof existing) =>
        wallpapers
          .map(({ wallpaperId, publishedAt }) => ({ wallpaperId, uploadedAt: publishedAt }))
          .sort(byId);
      expect((await listed(gateway)).sort(byId)).toEqual(expected([...kept, appeared]));

      await announce(undelivered.assetId, '1');
      await expect
        .poll(async () => (await listed(gateway)).sort(byId), waiting)
        .toEqual(expected([...kept, appeared, undelivered]));
    } finally {
      network.deliver();
      await gateway.close();
      await Promise.all([network.close(), user.close()]);
    }
  });
});
