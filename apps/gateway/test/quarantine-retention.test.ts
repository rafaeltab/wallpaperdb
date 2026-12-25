import {
  createDefaultTesterBuilder,
  DockerTesterBuilder,
  NatsTesterBuilder,
} from '@wallpaperdb/test-utils';
import { Effect, Layer, ManagedRuntime } from 'effect';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { natsProjectionLayer, NatsProjectionConsumer } from '../src/adapters/events/index.js';
import { ProjectCatalogue } from '../src/capabilities/projection/index.js';
import { drivingAdapterIntegrationTests } from './helpers/tags.js';

const Tester = createDefaultTesterBuilder()
  .with(DockerTesterBuilder)
  .with(NatsTesterBuilder)
  .build();
const tester = new Tester()
  .withNats((nats) => nats.withJetstream())
  .withStream('WALLPAPER')
  .withStream('ASSET')
  .withStream('PROFILE');
beforeAll(() => tester.setup());
afterAll(() => tester.destroy());

async function start() {
  const runtime = ManagedRuntime.make(
    natsProjectionLayer({ url: tester.nats.config.endpoints.fromHost, projectionVersion: 1 }).pipe(
      Layer.provide(
        Layer.succeed(ProjectCatalogue, { record: () => Effect.die('Unexpected projection') })
      )
    )
  );
  try {
    await runtime.runPromise(NatsProjectionConsumer);
  } finally {
    await runtime.dispose();
  }
}

it(
  'limits an unlimited quarantine without losing its records, and keeps an age an operator chose',
  drivingAdapterIntegrationTests,
  async () => {
    const day = 24 * 60 * 60 * 1_000_000_000;
    const connection = await tester.nats.getConnection();
    const manager = await connection.jetstreamManager();
    await start();
    const age = async () => (await manager.streams.info('GATEWAY_QUARANTINE')).config.max_age;
    try {
      await manager.streams.update('GATEWAY_QUARANTINE', { max_age: 0 });
      const { seq } = await connection.jetstream().publish('gateway.quarantine', 'retained record');
      await start();
      expect(await age()).toBe(14 * day);
      expect((await manager.streams.getMessage('GATEWAY_QUARANTINE', { seq })).string()).toBe(
        'retained record'
      );
      await manager.streams.update('GATEWAY_QUARANTINE', { max_age: 21 * day });
      await start();
      expect(await age()).toBe(21 * day);
      await manager.streams.update('GATEWAY_QUARANTINE', { max_age: 13 * day });
      await expect(start()).rejects.toMatchObject({
        _tag: 'NatsProjectionStartupError',
        cause: { _tag: 'QuarantineRetentionError', stream: 'GATEWAY_QUARANTINE' },
      });
    } finally {
      await manager.streams.update('GATEWAY_QUARANTINE', { max_age: 14 * day });
    }
  }
);

it.each(['WALLPAPER', 'ASSET', 'PROFILE'])(
  'refuses to start on a %s stream that keeps events for less than seven days',
  drivingAdapterIntegrationTests,
  async (stream) => {
    const day = 24 * 60 * 60 * 1_000_000_000;
    const manager = await (await tester.nats.getConnection()).jetstreamManager();
    try {
      await manager.streams.update(stream, { max_age: 6 * day });
      await expect(start()).rejects.toMatchObject({
        _tag: 'NatsProjectionStartupError',
        cause: { diagnostic: { code: 'EVENT_RETENTION_TOO_SHORT', stream } },
      });
      await manager.streams.update(stream, { max_age: 7 * day });
      await start();
    } finally {
      await manager.streams.update(stream, { max_age: 0 });
    }
  }
);
