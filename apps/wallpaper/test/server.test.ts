import { once } from 'node:events';
import { createServer } from 'node:net';
import {
  CONTRIBUTOR_ERASURE_COMMANDS_CONSUMER,
  CONTRIBUTOR_ERASURE_STREAM,
  ERASE_CONTRIBUTOR_SUBJECT,
} from '@wallpaperdb/events/schemas';
import { openPool } from '@wallpaperdb/test-utils/postgres';
import { createNatsContainer, type StartedNatsContainer } from '@wallpaperdb/testcontainers';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { Effect, Schema } from 'effect';
import { AckPolicy, connect } from 'nats';
import type { Pool } from 'pg';
import { GenericContainer, type StartedTestContainer, Wait } from 'testcontainers';
import { afterAll, beforeAll, expect, it } from 'vitest';
import type { Config } from '../src/config.js';
import { startWallpaper } from '../src/server.js';
import { serviceCompositionTests } from './helpers/tags.js';

let postgres: StartedTestContainer;
let nats: StartedNatsContainer;
let admin: Pool;
let closeAdmin: () => Promise<void>;

beforeAll(async () => {
  postgres = await new GenericContainer('postgres:16-alpine')
    .withEnvironment({ POSTGRES_PASSWORD: 'test', POSTGRES_DB: 'wallpaper' })
    .withExposedPorts(5432)
    .withWaitStrategy(Wait.forLogMessage('database system is ready to accept connections', 2))
    .start();
  nats = await createNatsContainer({ enableJetStream: true });
  ({ pool: admin, close: closeAdmin } = openPool(config(0).databaseUrl));
});

afterAll(async () => {
  await closeAdmin?.();
  await nats?.stop();
  await postgres?.stop();
});

function config(port: number, database = 'wallpaper'): Config {
  return {
    nodeEnv: 'test',
    port,
    databaseUrl: `postgresql://postgres:test@${postgres.getHost()}:${postgres.getMappedPort(5432)}/${database}`,
    natsUrl: nats.getConnectionUrl(),
    otelServiceName: 'wallpaper-server-contract',
  };
}

const decodeConnections = Schema.decodeUnknownSync(Schema.Struct({ num_connections: Schema.Int }));
async function brokerConnections(): Promise<number> {
  const response = await fetch(
    `http://${nats.getHost()}:${nats.getContainer().getMappedPort(8222)}/connz`,
    { signal: AbortSignal.timeout(3000) }
  );
  return decodeConnections(await response.json()).num_connections;
}

async function databaseConnections() {
  const { rows } = await admin.query<{ count: number }>(
    "SELECT count(*)::int AS count FROM pg_stat_activity WHERE datname = 'wallpaper' AND pid <> pg_backend_pid()"
  );
  return rows[0]?.count;
}

it('serves health and readiness through a real listener and releases its resources on scope exit', {
  ...serviceCompositionTests,
  timeout: 10000,
}, async () => {
  const baseline = await brokerConnections();
  const address = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const server = yield* startWallpaper(config(0));
        const address = server.address.replace('0.0.0.0', '127.0.0.1');
        yield* Effect.promise(async () => {
          const health = await fetch(`${address}/health`, { signal: AbortSignal.timeout(3000) });
          expect(health.status).toBe(200);
          expect(await health.json()).toMatchObject({
            status: 'healthy',
            checks: { database: true, nats: true, otel: true },
          });
          const ready = await fetch(`${address}/ready`, { signal: AbortSignal.timeout(3000) });
          expect(ready.status).toBe(200);
          expect(await ready.json()).toMatchObject({ ready: true });
          expect(await brokerConnections()).toBe(baseline + 1);
          expect(await databaseConnections()).toBe(1);
          const { rows } = await admin.query<{ count: number }>(
            "SELECT count(*)::int AS count FROM pg_tables WHERE schemaname = 'public'"
          );
          expect(rows[0]?.count).toBe(0);
          const identity = await admin.query<{ application_name: string }>(
            "SELECT application_name FROM pg_stat_activity WHERE datname = 'wallpaper' AND pid <> pg_backend_pid()"
          );
          expect(identity.rows).toEqual([{ application_name: 'wallpaper-server-contract' }]);
        });
        return address;
      })
    )
  );
  await expect.poll(brokerConnections).toBe(baseline);
  await expect.poll(databaseConnections).toBe(0);
  await expect(fetch(`${address}/ready`, { signal: AbortSignal.timeout(3000) })).rejects.toThrow();
});

it('releases acquired connections when the listener port is already occupied', {
  ...serviceCompositionTests,
  timeout: 10000,
}, async () => {
  const occupied = createServer();
  occupied.listen(0, '0.0.0.0');
  await once(occupied, 'listening');
  const address = occupied.address();
  if (!address || typeof address === 'string') throw new Error('Expected TCP listener');
  try {
    const baseline = await brokerConnections();
    const result = await Effect.runPromise(
      startWallpaper(config(address.port)).pipe(Effect.scoped, Effect.result)
    );
    expect(result._tag).toBe('Failure');
    if (result._tag === 'Failure') {
      expect(result.failure).toMatchObject({ _tag: 'StartupFailure', stage: 'listener' });
    }
    await expect.poll(brokerConnections).toBe(baseline);
    await expect.poll(databaseConnections).toBe(0);
  } finally {
    await new Promise<void>((resolve, reject) =>
      occupied.close((error) => (error ? reject(error) : resolve()))
    );
  }
});

async function createWorkflowDependencies(database: string) {
  await admin.query(`CREATE DATABASE ${database}`);
  const { pool, close } = openPool(config(0, database).databaseUrl);
  try {
    await migrate(drizzle(pool), { migrationsFolder: './drizzle' });
  } finally {
    await close();
  }
  const broker = await connect({ servers: nats.getConnectionUrl() });
  try {
    const manager = await broker.jetstreamManager();
    for (const [name, subject, durable_name] of [
      ['ASSET_RESULTS', 'asset.results.wallpaper', 'results_wallpaper'],
      [
        CONTRIBUTOR_ERASURE_STREAM,
        ERASE_CONTRIBUTOR_SUBJECT,
        CONTRIBUTOR_ERASURE_COMMANDS_CONSUMER,
      ],
    ] as const) {
      await manager.streams.add({ name, subjects: [subject] });
      await manager.consumers.add(name, { durable_name, ack_policy: AckPolicy.Explicit });
    }
  } finally {
    await broker.close();
  }
}

it('serves the backfill to the configured Gateway token only', {
  ...serviceCompositionTests,
  timeout: 20000,
}, async () => {
  const database = 'wallpaper_backfill';
  await createWorkflowDependencies(database);
  const token = 'gateway-backfill-token-of-more-than-32-characters';
  const credential = { user: 'application', password: 'test' };
  const requestPage = (address: string, authorization: string) =>
    fetch(`${address}/internal/backfill/wallpapers`, {
      method: 'POST',
      headers: { authorization, 'content-type': 'application/json' },
      body: JSON.stringify({ limit: 2 }),
      signal: AbortSignal.timeout(3000),
    });
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const server = yield* startWallpaper({
          ...config(0, database),
          gatewayBackfillServiceToken: token,
          workflow: {
            ownerNamespace: 'authors',
            identityProviders: [],
            credential,
            contributorErasure: { credential },
            operatorNotification: { url: 'https://controlled.test/events', token: 'test' },
            maxAttempts: 2,
            retryDelayMs: 1,
            pollMs: 100,
            shutdownTimeoutMs: 1000,
          },
        });
        const address = server.address.replace('0.0.0.0', '127.0.0.1');
        yield* Effect.promise(async () => {
          const page = await requestPage(address, `Bearer ${token}`);
          expect(page.status).toBe(200);
          expect(await page.json()).toEqual({ entities: [] });
          expect((await requestPage(address, 'Bearer another')).status).toBe(401);
        });
      })
    )
  );
});
