import { readFileSync, readdirSync } from 'node:fs';
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { ProfileUpdatedEventSchema } from '@wallpaperdb/events/schemas';
import { createNatsContainer } from '@wallpaperdb/testcontainers';
import { Layer, ManagedRuntime } from 'effect';
import { connect, type NatsConnection } from 'nats';
import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { databaseLayer } from '../src/adapters/database/index.js';
import { brokerLayer, eventPublisherLayer } from '../src/adapters/events/index.js';
import { attachmentPostgresLayer } from '../src/adapters/picture-attachments/index.js';
import { profileStoreLayer } from '../src/adapters/profiles/index.js';
import { ProfileEvents } from '../src/capabilities/maintenance/index.js';
import {
  PictureAttachments,
  pictureAttachmentsLayer,
} from '../src/capabilities/picture-attachments/index.js';
import { ProfileStore } from '../src/capabilities/profile/index.js';
import { profilePolicy } from './helpers/profiles.js';
import { drivenAdapterIntegrationTests } from './helpers/tags.js';

describe('Migration 0017 retiring old Profile pictures', drivenAdapterIntegrationTests, () => {
  let database: StartedPostgreSqlContainer;
  let nats: Awaited<ReturnType<typeof createNatsContainer>>;
  let sql: ReturnType<typeof postgres>;
  let connection: NatsConnection;

  beforeAll(async () => {
    [database, nats] = await Promise.all([
      new PostgreSqlContainer('postgres:16-alpine').start(),
      createNatsContainer(),
    ]);
    sql = postgres(database.getConnectionUri());
    connection = await connect({ servers: nats.getConnectionUrl() });
    const manager = await connection.jetstreamManager();
    await manager.streams.add({ name: 'WALLPAPER', subjects: ['wallpaper.>'] });
    await manager.streams.add({ name: 'PROFILE', subjects: ['profile.>'] });
  });

  afterAll(async () => {
    await connection?.close();
    await sql?.end();
    await nats?.stop();
    await database?.stop();
  });

  it('clears old pic_* Profiles with a valid profile.updated outbox event, preserves asset_* Profiles, and drops old picture storage tables', async () => {
    const directory = new URL('../drizzle/', import.meta.url);
    const files = readdirSync(directory)
      .filter((name) => name.endsWith('.sql'))
      .sort();
    const retirement = files.find((name) => name.startsWith('0017_'));
    if (!retirement) throw new Error('Expected migration 0017');
    for (const name of files.filter((name) => name < retirement)) {
      await sql.unsafe(readFileSync(new URL(name, directory), 'utf8'));
    }

    const createdAt = '2026-01-10T10:00:00.000Z';
    await sql`
      INSERT INTO profiles (id, display_name, handle, biography_markdown, picture_asset_id, version, created_at, updated_at)
      VALUES
        ('user_old', 'Old Picture Owner', 'old-owner', 'Bio old', 'pic_01JOLDLEGACY0000000000000', 3, ${createdAt}, ${createdAt}),
        ('user_asset', 'Asset Picture Owner', 'asset-owner', 'Bio asset', 'asset_01JCURRENT0000000000000', 4, ${createdAt}, ${createdAt}),
        ('user_none', 'No Picture Owner', 'no-picture', '', NULL, 1, ${createdAt}, ${createdAt})
    `;
    await sql`
      INSERT INTO handle_claims (handle, profile_id, kind, created_at, expires_at)
      VALUES
        ('old-owner', 'user_old', 'profile', ${createdAt}, NULL),
        ('old-alias', 'user_old', 'alias', ${createdAt}, '2026-06-01T00:00:00.000Z'),
        ('asset-owner', 'user_asset', 'profile', ${createdAt}, NULL),
        ('no-picture', 'user_none', 'profile', ${createdAt}, NULL)
    `;
    await sql`
      INSERT INTO profile_picture_assets
        (id, profile_id, storage_bucket, storage_key, mime_type, width, height, file_size_bytes, state, created_at)
      VALUES
        ('pic_01JOLDLEGACY0000000000000', 'user_old', 'profile-pictures', 'user_old/pic_01JOLDLEGACY0000000000000.webp', 'image/webp', 512, 512, 1024, 'active', ${createdAt})
    `;

    await sql.unsafe(readFileSync(new URL(retirement, directory), 'utf8'));

    expect(
      await sql`SELECT to_regclass('public.profile_picture_assets') AS tbl, to_regtype('public.picture_asset_state') AS typ`
    ).toEqual([{ tbl: null, typ: null }]);

    const rows = await sql`
      SELECT id, picture_asset_id, version
      FROM profiles
      ORDER BY id
    `;
    expect(rows).toEqual([
      { id: 'user_asset', picture_asset_id: 'asset_01JCURRENT0000000000000', version: 4 },
      { id: 'user_none', picture_asset_id: null, version: 1 },
      { id: 'user_old', picture_asset_id: null, version: 4 },
    ]);

    const outbox = await sql`
      SELECT id, subject, aggregate_id, payload, published_at
      FROM outbox_events
      ORDER BY id
    `;
    expect(outbox).toHaveLength(1);
    const [row] = outbox;
    expect(row).toMatchObject({
      subject: 'profile.updated',
      aggregate_id: 'user_old',
      published_at: null,
    });
    const parsed = ProfileUpdatedEventSchema.parse(row.payload);
    expect(parsed).toMatchObject({
      eventId: row.id,
      eventType: 'profile.updated',
      change: {
        type: 'picture-changed',
        before: 'pic_01JOLDLEGACY0000000000000',
        after: null,
        source: 'remove',
        asset: null,
      },
      profile: {
        id: 'user_old',
        displayName: 'Old Picture Owner',
        handle: 'old-owner',
        biographyMarkdown: 'Bio old',
        pictureAssetId: null,
        version: 4,
        aliases: [
          {
            handle: 'old-alias',
            createdAt,
            expiresAt: '2026-06-01T00:00:00.000Z',
          },
        ],
      },
    });

    // Verify the migrated outbox row publishes cleanly via eventPublisherLayer and the owner can attach a fresh picture.
    const databaseUrl = database.getConnectionUri();
    const dbLayer = databaseLayer({ databaseUrl });
    const runtime = ManagedRuntime.make(
      Layer.mergeAll(
        eventPublisherLayer().pipe(
          Layer.provide(
            brokerLayer({
              url: nats.getConnectionUrl(),
              stream: 'WALLPAPER',
              serviceName: 'user-migration-test',
            })
          )
        ),
        profileStoreLayer(profilePolicy),
        pictureAttachmentsLayer.pipe(
          Layer.provide(
            attachmentPostgresLayer({
              maxAttempts: 2,
              retryDelayMs: 1,
              leaseMs: 1000,
            })
          )
        )
      ).pipe(Layer.provide(dbLayer))
    );
    try {
      await runtime.runPromise(ProfileEvents.use((events) => events.publish(row.id)));
      const manager = await connection.jetstreamManager();
      expect((await manager.streams.info('PROFILE')).state.messages).toBe(1);
      const published = await manager.streams.getMessage('PROFILE', {
        last_by_subj: 'profile.updated',
      });
      expect(ProfileUpdatedEventSchema.parse(JSON.parse(published.string()))).toEqual(parsed);

      const loaded = await runtime.runPromise(
        ProfileStore.use((store) => store.read('user_old', new Date()))
      );
      expect(loaded).toMatchObject({ id: 'user_old', pictureAssetId: null, version: 4 });

      const begun = await runtime.runPromise(
        PictureAttachments.use((attachments) =>
          attachments.begin({ profileId: 'user_old' }, 'post-retirement-upload', 4)
        )
      );
      expect(begun).toMatchObject({
        kind: 'attachment',
        attachment: { profileId: 'user_old', expectedVersion: 4, state: 'creating-asset' },
      });
    } finally {
      await runtime.dispose();
    }
  });
});
