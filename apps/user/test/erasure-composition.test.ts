import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { createNatsContainer, type StartedNatsContainer } from '@wallpaperdb/testcontainers';
import { drizzle } from 'drizzle-orm/postgres-js';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import { Effect } from 'effect';
import type { FastifyInstance } from 'fastify';
import { connect, type NatsConnection } from 'nats';
import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { ErasureFailure, type LedgerEntry } from '../src/capabilities/erasure/index.js';
import type { Config } from '../src/config.js';
import { profilePolicy } from './helpers/profiles.js';
import { serviceCompositionTests } from './helpers/tags.js';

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

  it('announces the erasure and finishes the identity deletion after a restart', async () => {
    const attempts: string[] = [];
    let clerkAvailable = false;
    let ledgerAvailable = false;
    const ledger: LedgerEntry[] = [];
    const start = () =>
      createApp(config, {
        identities: {
          getIdentity: () =>
            Effect.succeed({ displayName: 'Ada', firstName: null, lastName: null }),
        },
        erasureLedger: {
          record: (entry) =>
            Effect.suspend(() => {
              if (!ledgerAvailable)
                return Effect.fail(new ErasureFailure({ operation: 'record-entry', cause: null }));
              ledger.push(entry);
              return Effect.void;
            }),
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
    expect(await announced()).toBeUndefined();
    expect(attempts).toEqual([]);

    ledgerAvailable = true;
    await sql`update profile_erasures set ledger_due_at = now()`;
    await expect.poll(() => attempts.length, { timeout: 10_000 }).toBeGreaterThan(0);
    expect(ledger).toEqual([{ profileId: 'user_1', startedAt: expect.any(Date) }]);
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
