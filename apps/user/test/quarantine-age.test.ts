import { createNatsContainer } from '@wallpaperdb/testcontainers';
import { Effect, Layer, Logger, ManagedRuntime } from 'effect';
import { connect, type NatsConnection } from 'nats';
import { afterAll, beforeAll, expect, it } from 'vitest';
import {
  brokerLayer,
  ConsumerHealth,
  ownershipConsumerLayer,
} from '../src/adapters/events/index.js';
import { Maintenance } from '../src/capabilities/maintenance/index.js';
import { drivingAdapterIntegrationTests } from './helpers/tags.js';

let nats: Awaited<ReturnType<typeof createNatsContainer>>;
let connection: NatsConnection;
beforeAll(async () => {
  nats = await createNatsContainer();
  connection = await connect({ servers: nats.getConnectionUrl() });
  const manager = await connection.jetstreamManager();
  await manager.streams.add({ name: 'WALLPAPER', subjects: ['wallpaper.>'] });
  await manager.streams.add({ name: 'ASSET', subjects: ['asset.capabilities'] });
});
afterAll(async () => {
  await connection?.close();
  await nats?.stop();
});

async function restartWithQuarantineAge(maxAge: number) {
  const options = {
    url: nats.getConnectionUrl(),
    stream: 'WALLPAPER',
    serviceName: 'quarantine-age-contract',
  };
  const warnings: unknown[] = [];
  const captureWarnings = Logger.layer([
    Logger.make(({ logLevel, message }) => {
      if (logLevel === 'Warn') warnings.push(message);
    }),
  ]);
  const makeRuntime = () =>
    ManagedRuntime.make(
      ownershipConsumerLayer(options).pipe(
        Layer.provide(brokerLayer(options)),
        Layer.provide(
          Layer.succeed(Maintenance, {
            publishPending: () => Effect.die('no input'),
            cleanupEvents: () => Effect.die('no input'),
            prunePublications: () => Effect.die('no input'),
            expireAliases: () => Effect.die('no input'),
            recordAssetCapabilities: () => Effect.die('no input'),
            wallpaperDeleted: () => Effect.die('unexpected'),
            forgetDeletedWallpapers: () => Effect.die('unexpected'),
            recordWallpaperOwnership: () => Effect.die('no input'),
          })
        ),
        Layer.provide(captureWarnings)
      )
    );
  const manager = await connection.jetstreamManager();
  const initial = makeRuntime();
  await initial.runPromise(ConsumerHealth);
  await initial.dispose();
  const original = (await manager.streams.info('USER_QUARANTINE')).config.max_age;
  const { subjects } = (await manager.streams.update('USER_QUARANTINE', { max_age: maxAge }))
    .config;
  const { seq } = await connection.jetstream().publish(subjects[0] ?? '', 'retained record');
  const restarted = makeRuntime();
  try {
    const failure = await restarted.runPromise(ConsumerHealth).then(
      () => undefined,
      (error: unknown) => error
    );
    const { config } = await manager.streams.info('USER_QUARANTINE');
    const record = await manager.streams.getMessage('USER_QUARANTINE', { seq });
    return { failure, warnings, maxAge: config.max_age, record: record.string() };
  } finally {
    await restarted.dispose();
    await manager.streams.update('USER_QUARANTINE', { max_age: original });
  }
}
const day = 24 * 60 * 60 * 1_000_000_000;

it.each([
  { maxAge: 60 * day, actual: '60d' },
  { maxAge: 0, actual: 'Infinity' },
])(
  'starts with a warning when quarantine keeps messages for $actual, longer than expected',
  drivingAdapterIntegrationTests,
  async ({ maxAge, actual }) => {
    const restart = await restartWithQuarantineAge(maxAge);
    expect(restart.failure).toBeUndefined();
    expect(restart.maxAge).toBe(maxAge);
    expect(restart.warnings).toEqual([
      [
        expect.stringContaining('longer than expected'),
        {
          'quarantine.stream': 'USER_QUARANTINE',
          'quarantine.age_limit': actual,
          'quarantine.expected_age_limit': '14d',
        },
      ],
    ]);
  }
);

it(
  'lowers the former limit of 30 days to 14 days without losing records',
  drivingAdapterIntegrationTests,
  async () => {
    expect(await restartWithQuarantineAge(30 * day)).toEqual({
      failure: undefined,
      warnings: [],
      maxAge: 14 * day,
      record: 'retained record',
    });
  }
);

it(
  'refuses to start when quarantine keeps messages shorter than expected, naming both limits',
  drivingAdapterIntegrationTests,
  async () => {
    const restart = await restartWithQuarantineAge(13 * day);
    expect(restart.failure).toMatchObject({
      _tag: 'MaintenanceFailure',
      operation: 'quarantine-configuration',
      cause: { message: expect.stringMatching(/at least 14d.*found 13d/) },
    });
    expect(restart.maxAge).toBe(13 * day);
    expect(restart.warnings).toEqual([]);
  }
);
