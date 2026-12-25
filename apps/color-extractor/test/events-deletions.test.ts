import {
  createDefaultTesterBuilder,
  DockerTesterBuilder,
  NatsTesterBuilder,
} from '@wallpaperdb/test-utils';
import { Effect, Layer, ManagedRuntime } from 'effect';
import { afterAll, beforeAll, expect, it } from 'vitest';
import {
  DeletionConsumerHealth,
  natsDeletionConsumerLayer,
  natsEventsLayer,
} from '../src/adapters/events/index.js';
import { DeletedAssets } from '../src/capabilities/analysis/index.js';
import { ExtractionUnavailable } from '../src/capabilities/extraction/index.js';
import { assetCapabilities, wallpaperDeleted } from './fixtures/deletion-events.js';
import { drivingAdapterIntegrationTests } from './helpers/tags.js';

const Tester = createDefaultTesterBuilder()
  .with(DockerTesterBuilder)
  .with(NatsTesterBuilder)
  .build();
const tester = new Tester()
  .withNats((n) => n.withJetstream())
  .withStream('WALLPAPER')
  .withStream('ASSET');
beforeAll(() => tester.setup(), 60000);
afterAll(() => tester.destroy());

it(
  'forgets the Assets that either owner announced before it started, and retries past three attempts',
  drivingAdapterIntegrationTests,
  async () => {
    const js = await tester.nats.getJsClient();
    for (const event of [
      wallpaperDeleted('deleted'),
      assetCapabilities('live', false),
      assetCapabilities('ended', true),
      assetCapabilities('unlucky', true),
    ])
      await js.publish(event.type, JSON.stringify(event));
    const forgotten: string[] = [];
    let failures = 6;
    const options = {
      url: tester.nats.config.endpoints.fromHost,
      stream: 'WALLPAPER',
      serviceName: 'deletion-contract',
      retryDelayMs: 1,
      shutdownTimeoutMs: 200,
    };
    const runtime = ManagedRuntime.make(
      natsDeletionConsumerLayer({
        ...options,
        wallpaperStream: 'WALLPAPER',
        assetStream: 'ASSET',
      }).pipe(
        Layer.provide(natsEventsLayer(options)),
        Layer.provide(
          Layer.succeed(DeletedAssets, {
            measured: () => Effect.die('unused'),
            sweep: () => Effect.die('unused'),
            forget: (assetIds) =>
              Effect.suspend(() => {
                if (assetIds.includes('unlucky') && failures-- > 0)
                  return Effect.fail(
                    new ExtractionUnavailable({ operation: 'forget', cause: 'offline' })
                  );
                forgotten.push(...assetIds);
                return Effect.succeed(assetIds.length);
              }),
          })
        )
      )
    );
    try {
      expect(await runtime.runPromise(DeletionConsumerHealth.use((h) => h.check()))).toBe(true);
      const manager = await (await tester.nats.getConnection()).jetstreamManager();
      await expect
        .poll(async () => {
          const consumers = [
            await manager.consumers.info('WALLPAPER', 'color-extractor-wallpaper-deleted-consumer'),
            await manager.consumers.info('ASSET', 'color-extractor-asset-capabilities-consumer'),
          ];
          return consumers.map((c) => c.num_pending + c.num_ack_pending);
        })
        .toEqual([0, 0]);
      expect(forgotten.sort()).toEqual(['deleted', 'ended', 'unlucky']);
      expect((await manager.streams.info('COLOR_EXTRACTOR_QUARANTINE')).state.messages).toBe(0);
    } finally {
      await runtime.dispose();
    }
  }
);
