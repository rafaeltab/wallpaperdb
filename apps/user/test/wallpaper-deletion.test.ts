import {
  createDefaultTesterBuilder,
  DockerTesterBuilder,
  NatsTesterBuilder,
} from '@wallpaperdb/test-utils';
import { Effect, Layer, ManagedRuntime } from 'effect';
import { connect, headers } from 'nats';
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import {
  brokerLayer,
  ConsumerHealth,
  ownershipConsumerLayer,
  wallpaperHistoryLayer,
} from '../src/adapters/events/index.js';
import { Maintenance, WallpaperHistory } from '../src/capabilities/maintenance/index.js';
import { unusedMaintenance } from './helpers/maintenance.js';
import { drivenAdapterIntegrationTests, drivingAdapterIntegrationTests } from './helpers/tags.js';

const Tester = createDefaultTesterBuilder()
  .with(DockerTesterBuilder)
  .with(NatsTesterBuilder)
  .build();
const tester = new Tester()
  .withNats((nats) => nats.withJetstream())
  .withStream('WALLPAPER')
  .withStream('ASSET');
beforeAll(() => tester.setup());
afterAll(() => tester.destroy());
beforeEach(async () => {
  const manager = await (await tester.nats.getConnection()).jetstreamManager();
  await manager.streams.purge('WALLPAPER');
});

it(
  'reads deletions of published Wallpapers through their own durable consumer',
  drivingAdapterIntegrationTests,
  async () => {
    const options = {
      url: tester.nats.config.endpoints.fromHost,
      stream: 'WALLPAPER',
      serviceName: 'user-wallpaper-deletion',
      shutdownTimeoutMs: 200,
    };
    const deleted: string[] = [];
    const runtime = ManagedRuntime.make(
      ownershipConsumerLayer(options).pipe(
        Layer.provide(brokerLayer(options)),
        Layer.provide(
          Layer.succeed(Maintenance, {
            ...unusedMaintenance,
            wallpaperDeleted: (wallpaperId) => Effect.sync(() => void deleted.push(wallpaperId)),
          })
        )
      )
    );
    const connection = await connect({ servers: options.url });
    const manager = await connection.jetstreamManager();
    const event = {
      specversion: '1.0',
      source: 'https://wallpaperdb/wallpaper',
      id: 'deleted-occurrence',
      type: 'wallpaper.deleted',
      time: '2030-01-01T00:00:00.000Z',
      datacontenttype: 'application/json',
      correlationid: 'wallpaper',
      data: { wallpaperId: 'wallpaper', assetId: 'asset', version: 3 },
    };
    const contradicting = headers();
    contradicting.set('ce-id', 'contradiction');
    try {
      await runtime.runPromise(ConsumerHealth);
      const js = connection.jetstream();
      const quarantined = (await manager.streams.info('USER_QUARANTINE')).state.messages;
      const invalid = [
        { payload: JSON.stringify({ ...event, type: 'wallpaper.published' }) },
        { payload: JSON.stringify({ ...event, data: { ...event.data, contributorId: 'user' } }) },
        { payload: JSON.stringify(event), headers: contradicting },
      ];
      for (const { payload, headers } of invalid)
        await js.publish('wallpaper.deleted', payload, { headers });
      const { seq } = await js.publish('wallpaper.deleted', JSON.stringify(event));
      await expect
        .poll(
          async () =>
            (await manager.consumers.info('WALLPAPER', 'user-wallpaper-deletion')).ack_floor
              .stream_seq
        )
        .toBe(seq);
      expect(deleted).toEqual(['wallpaper']);
      expect((await manager.streams.info('USER_QUARANTINE')).state.messages).toBe(
        quarantined + invalid.length
      );
    } finally {
      await runtime.dispose();
      await connection.close();
    }
  }
);

it(
  'dates the oldest Wallpaper event that can still be replayed',
  drivenAdapterIntegrationTests,
  async () => {
    const options = {
      url: tester.nats.config.endpoints.fromHost,
      stream: 'WALLPAPER',
      serviceName: 'user-wallpaper-history',
    };
    const runtime = ManagedRuntime.make(
      wallpaperHistoryLayer(options).pipe(Layer.provide(brokerLayer(options)))
    );
    const oldest = () => runtime.runPromise(WallpaperHistory.use((history) => history.oldest()));
    try {
      expect(await oldest()).toBeNull();
      const connection = await tester.nats.getConnection();
      const manager = await connection.jetstreamManager();
      const { seq } = await connection.jetstream().publish('wallpaper.published', 'first');
      await connection.jetstream().publish('wallpaper.published', 'second');
      const first = await manager.streams.getMessage('WALLPAPER', { seq });
      expect(await oldest()).toEqual(new Date(first.time));
    } finally {
      await runtime.dispose();
    }
  }
);
