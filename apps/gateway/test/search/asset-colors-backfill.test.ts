import { backfillPageSchema } from '@wallpaperdb/backfill';
import {
  createDefaultTesterBuilder,
  DockerTesterBuilder,
  PostgresTesterBuilder,
} from '@wallpaperdb/test-utils';
import { Redacted } from 'effect';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { gatewayDsl } from '../dsl/index.js';
import { serveEmptyOwners, startColorExtractor } from '../dsl/protocols/owner-applications.js';
import { slowNetwork } from '../dsl/protocols/slow-network.js';
import { serviceCompositionTests } from '../tags.js';

const contributor = 'user_contributor';
const waiting = { timeout: 30_000 };
const PostgresTester = createDefaultTesterBuilder()
  .with(DockerTesterBuilder)
  .with(PostgresTesterBuilder)
  .build();

describe('Gateway filling a new index with colors', serviceCompositionTests, () => {
  const stack = gatewayDsl.withRealStack({ app: false });
  const database = new PostgresTester().withPostgres();
  let owner: Awaited<ReturnType<typeof startColorExtractor>>;

  beforeAll(async () => {
    await Promise.all([stack.setup(), database.setup()]);
    owner = await startColorExtractor({
      databaseUrl: database.postgres.config.connectionStrings.fromHost,
      natsUrl: stack.nats.config.endpoints.fromHost,
      token: gatewayDsl.backfillToken,
    });
  }, gatewayDsl.openSearch.setupTimeout);

  afterAll(async () => {
    await owner?.stop();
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

  const redQuery = { profileId: contributor, color: { targets: [{ color: '#FF0000' }] } };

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
      await gateway.expectRankedWallpapers(['b-appeared', 'a-remeasured'], redQuery);
      await gateway.expectNotReady();

      network.deliver();
      await gateway.expectEventuallyReady(waiting.timeout);

      // Gateway may read a page again, so the number of reads is not fixed.
      const stale = backfillPageSchema.parse(JSON.parse(network.late() ?? 'null'));
      expect(
        stale.entities.map(({ id }) => id),
        'the page read before the deletions'
      ).toEqual(expect.arrayContaining(['asset-a-deleted', 'asset-a-unknown']));
      expect(stale.nextCursor, 'another page follows').toBeDefined();
      await gateway.expectRankedWallpapers(
        ['a-kept', 'b-appeared', 'z-kept', 'a-remeasured'],
        redQuery
      );
      await stack.expectColorRecordCount(
        ['asset-a-deleted', 'asset-a-unknown'],
        0,
        config.opensearchAssetColorsIndex,
        'colors of deleted Wallpapers'
      );

      await publishWallpaper('a-late');
      await gateway.expectEventuallyRankedWallpapers(
        ['a-kept', 'a-late', 'b-appeared', 'z-kept', 'a-remeasured'],
        redQuery,
        waiting
      );
    } finally {
      network.deliver();
      await gateway.close();
      await Promise.all([network.close(), others.close()]);
    }
  });
});
