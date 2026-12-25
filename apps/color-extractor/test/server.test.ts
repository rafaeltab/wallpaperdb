import { createServer } from 'node:net';
import { once } from 'node:events';
import {
  createDefaultTesterBuilder,
  DockerTesterBuilder,
  NatsTesterBuilder,
  PostgresTesterBuilder,
} from '@wallpaperdb/test-utils';
import { Effect, Schema } from 'effect';
import { afterAll, beforeAll, expect, it } from 'vitest';
import type { Config } from '../src/config.js';
import { startColorExtractor } from '../src/server.js';
import { migrateMeasurements } from './fixtures/database.js';
import { serviceCompositionTests } from './helpers/tags.js';

const Tester = createDefaultTesterBuilder()
  .with(DockerTesterBuilder)
  .with(PostgresTesterBuilder)
  .with(NatsTesterBuilder)
  .build();
const tester = new Tester()
  .withPostgres()
  .withNats((nats) => nats.withJetstream())
  .withStream('WALLPAPER')
  .withStream('ASSET');
beforeAll(async () => {
  await tester.setup();
  await migrateMeasurements(tester.postgres.config.connectionStrings.fromHost);
});
afterAll(() => tester.destroy());

function config(port: number): Config {
  return {
    nodeEnv: 'test',
    port,
    natsUrl: tester.nats.config.endpoints.fromHost,
    natsStream: 'WALLPAPER',
    assetStream: 'ASSET',
    otelServiceName: 'color-extractor-server-contract',
    analysis: {
      assetServiceUrl: 'http://127.0.0.1:3003',
      serviceToken: 'test-analysis-token',
      databaseUrl: tester.postgres.config.connectionStrings.fromHost,
      operatorNotification: {
        url: 'http://127.0.0.1:3012/events',
        token: 'test-inbox-token',
      },
    },
  };
}
const decodeConnections = Schema.decodeUnknownSync(Schema.Struct({ num_connections: Schema.Int }));
async function connections(): Promise<number> {
  const container = tester.nats.config.container.getContainer();
  const response = await fetch(`http://127.0.0.1:${container.getMappedPort(8222)}/connz`);
  return decodeConnections(await response.json()).num_connections;
}

it('serves readiness through a real listener and releases the listener and broker on scope exit', {
  ...serviceCompositionTests,
  timeout: 10000,
}, async () => {
  const baseline = await connections();
  let address = '';
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const server = yield* startColorExtractor(config(0));
        address = server.address.replace('0.0.0.0', '127.0.0.1');
        yield* Effect.promise(async () => {
          const response = await fetch(`${address}/ready`);
          expect(response.status).toBe(200);
          expect(await response.json()).toMatchObject({ ready: true });
          expect(await connections()).toBe(baseline + 1);
        });
      })
    )
  );
  await expect.poll(connections).toBe(baseline);
  await expect(fetch(`${address}/ready`)).rejects.toThrow();
});

it('releases acquired broker resources when its HTTP port is already occupied', {
  ...serviceCompositionTests,
  timeout: 10000,
}, async () => {
  const occupied = createServer();
  occupied.listen(0, '0.0.0.0');
  await once(occupied, 'listening');
  const address = occupied.address();
  if (!address || typeof address === 'string') throw new Error('Expected TCP listener');
  try {
    const baseline = await connections();
    const result = await Effect.runPromise(
      startColorExtractor(config(address.port)).pipe(Effect.scoped, Effect.result)
    );
    expect(result._tag).toBe('Failure');
    if (result._tag === 'Failure') {
      expect(result.failure).toMatchObject({ _tag: 'StartupFailure', stage: 'listener' });
    }
    await expect.poll(connections).toBe(baseline);
  } finally {
    await new Promise<void>((resolve, reject) =>
      occupied.close((error) => (error ? reject(error) : resolve()))
    );
  }
});
