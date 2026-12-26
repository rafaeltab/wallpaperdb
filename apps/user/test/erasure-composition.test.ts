import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import {
  ERASURE_LEDGER_RETENTION_MS,
  ERASURE_LEDGER_STREAM,
  ERASURE_LEDGER_SUBJECT,
} from '@wallpaperdb/events/schemas';
import { createNatsContainer, type StartedNatsContainer } from '@wallpaperdb/testcontainers';
import { drizzle } from 'drizzle-orm/postgres-js';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import { Effect, Metric } from 'effect';
import type { FastifyInstance } from 'fastify';
import { connect, type NatsConnection } from 'nats';
import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { erasureLedgerLayer } from '../src/adapters/erasure/index.js';
import { createApp } from '../src/app.js';
import { ErasureFailure, ErasureLedger } from '../src/capabilities/erasure/index.js';
import type { Config } from '../src/config.js';
import { profilePolicy } from './helpers/profiles.js';
import { serviceCompositionTests } from './helpers/tags.js';

/** The gauge behind the alert that names a waiting ledger. */
const ledgerHealth = async () => {
  const snapshots = await Effect.runPromise(Metric.snapshot);
  const gauge = snapshots.find(
    ({ id, attributes }) =>
      id === 'user.dependency.last_operation_healthy' && attributes?.dependency === 'erasure-ledger'
  );
  return gauge?.type === 'Gauge' ? Number(gauge.state.value) : undefined;
};

describe('User erasure production composition', serviceCompositionTests, () => {
  let database: StartedPostgreSqlContainer;
  let broker: StartedNatsContainer;
  let sql: ReturnType<typeof postgres>;
  let nats: NatsConnection;
  let config: Config;
  let app: FastifyInstance | undefined;

  beforeAll(async () => {
    [database, broker] = await Promise.all([
      new PostgreSqlContainer('postgres:16-alpine').start(),
      createNatsContainer(),
    ]);
    nats = await connect({ servers: broker.getConnectionUrl() });
    const manager = await nats.jetstreamManager();
    await manager.streams.add({ name: 'WALLPAPER', subjects: ['wallpaper.>'] });
    await manager.streams.add({ name: 'PROFILE', subjects: ['profile.>'] });
    await manager.streams.add({ name: 'ASSET', subjects: ['asset.capabilities'] });
    const databaseUrl = database.getConnectionUri().replace('localhost', '127.0.0.1');
    sql = postgres(databaseUrl);
    await migrate(drizzle(sql), { migrationsFolder: './drizzle' });
    config = {
      ...profilePolicy,
      port: 3009,
      nodeEnv: 'test',
      databaseUrl,
      natsUrl: broker.getConnectionUrl(),
      natsStream: 'WALLPAPER',
      otelServiceName: 'user-erasure-test',
      profilePictureImportTimeoutMs: 10_000,
      profilePictureImportHosts: ['img.clerk.com'],
    };
  });
  afterAll(async () => {
    await app?.close();
    await sql?.end();
    await nats?.close();
    await Promise.all([database?.stop(), broker?.stop()]);
  });

  it('announces the erasure once its ledger is back and finishes the identity deletion after a restart', async () => {
    const attempts: string[] = [];
    let clerkAvailable = false;
    const ledger = erasureLedgerLayer({
      natsUrl: broker.getConnectionUrl(),
      user: 'user',
      password: 'password',
    });
    const start = () =>
      createApp(config, {
        identities: {
          getIdentity: () =>
            Effect.succeed({ displayName: 'Ada', firstName: null, lastName: null }),
        },
        erasureLedger: {
          record: (entry) =>
            ErasureLedger.use(({ record }) => record(entry)).pipe(Effect.provide(ledger)),
        },
        identityDeletion: {
          delete: (profileId) =>
            Effect.suspend(() => {
              attempts.push(profileId);
              return clerkAvailable
                ? Effect.void
                : Effect.fail(new ErasureFailure({ operation: 'delete-identity', cause: null }));
            }),
        },
      });
    const headers = {
      authorization: `Bearer ${Buffer.from(JSON.stringify({ id: 'user_1' })).toString('base64')}`,
    };
    const post = (server: FastifyInstance, url: string) =>
      server.inject({ method: 'POST', url, headers });

    const first = await start();
    app = first;
    expect((await post(first, '/profile/me/ensure')).statusCode).toBe(200);
    expect((await post(first, '/profile/me/erasure')).statusCode).toBe(202);
    expect((await post(first, '/profile/me/ensure')).statusCode).toBe(410);
    const exported = await first.inject({ url: '/profile/me/export', headers });
    expect(exported.statusCode).toBe(410);
    expect(exported.json()).toMatchObject({ title: 'Profile erased' });
    expect(await sql`select id from profiles`).toEqual([]);
    const edit = await first.inject({
      method: 'PATCH',
      url: '/profile/me',
      headers,
      payload: { displayName: 'Grace', expectedVersion: 1 },
    });
    expect(edit.statusCode).toBe(410);

    const manager = await nats.jetstreamManager();
    const announced = () =>
      manager.streams
        .getMessage('PROFILE', { last_by_subj: 'profile.deleted' })
        .catch(() => undefined);
    // The ledger's stream doesn't exist yet, so the entry can't be written.
    await expect.poll(ledgerHealth, { timeout: 10_000 }).toBe(0);
    expect(await announced()).toBeUndefined();
    expect(attempts).toEqual([]);

    await manager.streams.add({
      name: ERASURE_LEDGER_STREAM,
      subjects: [ERASURE_LEDGER_SUBJECT],
      max_age: ERASURE_LEDGER_RETENTION_MS * 1_000_000,
    });
    await sql`update profile_erasures set ledger_due_at = now()`;
    await expect.poll(() => attempts.length, { timeout: 10_000 }).toBeGreaterThan(0);
    expect(await ledgerHealth()).toBe(1);
    const entry = await manager.streams.getMessage(ERASURE_LEDGER_STREAM, { seq: 1 });
    expect(entry.json()).toMatchObject({ profileId: 'user_1' });
    await expect.poll(announced, { timeout: 10_000 }).toBeDefined();
    const message = await announced();
    expect(message?.json()).toMatchObject({
      eventType: 'profile.deleted',
      profile: { id: 'user_1', version: 2 },
    });
    expect(message?.header.get('ce-type')).toBe('profile.deleted');
    expect(message?.header.get('ce-id')).toBe(message?.json<{ eventId: string }>().eventId);
    await expect.poll(() => sql`select id from outbox_events`, { timeout: 10_000 }).toHaveLength(0);

    await first.close();
    clerkAvailable = true;
    app = await start();
    await expect
      .poll(() => sql`select profile_id from profile_erasures where expires_at is not null`, {
        timeout: 15_000,
      })
      .toEqual([{ profile_id: 'user_1' }]);
    expect(new Set(attempts)).toEqual(new Set(['user_1']));
  });
});
