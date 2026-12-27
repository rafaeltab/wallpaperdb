import { Effect } from 'effect';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { gatewayDsl } from './dsl/index.js';
import { drivingAdapterIntegrationTests } from './tags.js';

const broker = gatewayDsl.nats.broker();
beforeAll(() => broker.setup());
afterAll(() => broker.destroy());

async function runConsumerOnce() {
  const { runtime } = await broker.startConsumer({
    record: () => Effect.die('Unexpected projection'),
  });
  await runtime.dispose();
}

it(
  'limits an unlimited quarantine without losing its records, and keeps an age an operator chose',
  drivingAdapterIntegrationTests,
  async () => {
    const day = 24 * 60 * 60 * 1_000_000_000;
    const manager = await broker.manager();
    await runConsumerOnce();
    const age = async () => (await manager.streams.info('GATEWAY_QUARANTINE')).config.max_age;
    try {
      await manager.streams.update('GATEWAY_QUARANTINE', { max_age: 0 });
      const { seq } = await broker.publish('gateway.quarantine', 'retained record');
      await runConsumerOnce();
      expect(await age()).toBe(14 * day);
      expect((await manager.streams.getMessage('GATEWAY_QUARANTINE', { seq })).string()).toBe(
        'retained record'
      );

      await manager.streams.update('GATEWAY_QUARANTINE', { max_age: 21 * day });
      await runConsumerOnce();
      expect(await age()).toBe(21 * day);
      await manager.streams.update('GATEWAY_QUARANTINE', { max_age: 13 * day });
      await expect(runConsumerOnce()).rejects.toMatchObject({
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
    const manager = await broker.manager();
    try {
      await manager.streams.update(stream, { max_age: 6 * day });
      await expect(runConsumerOnce()).rejects.toMatchObject({
        _tag: 'NatsProjectionStartupError',
        cause: { diagnostic: { code: 'EVENT_RETENTION_TOO_SHORT', stream } },
      });
      await manager.streams.update(stream, { max_age: 7 * day });
      await runConsumerOnce();
    } finally {
      await manager.streams.update(stream, { max_age: 0 });
    }
  }
);
