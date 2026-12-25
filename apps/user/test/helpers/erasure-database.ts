import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { drizzle } from 'drizzle-orm/postgres-js';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import { type Effect, Layer, ManagedRuntime } from 'effect';
import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach } from 'vitest';
import { databaseLayer } from '../../src/adapters/database/index.js';
import { erasureStoreLayer } from '../../src/adapters/erasure/index.js';
import { eventStoreLayer } from '../../src/adapters/events/index.js';
import { attachmentPostgresLayer } from '../../src/adapters/picture-attachments/store.js';
import { pictureImportStoreLayer } from '../../src/adapters/picture-imports/index.js';
import { profileStoreLayer } from '../../src/adapters/profiles/index.js';
import { ErasureStore } from '../../src/capabilities/erasure/index.js';
import type { MaintenanceStore } from '../../src/capabilities/maintenance/index.js';
import {
  type AttachmentDelivery,
  PictureAttachments,
  pictureAttachmentsLayer,
} from '../../src/capabilities/picture-attachments/index.js';
import type { PictureImportStore } from '../../src/capabilities/picture-imports/index.js';
import { ProfileStore } from '../../src/capabilities/profile/index.js';
import { profilePolicy } from './profiles.js';

type Services =
  | ErasureStore
  | ProfileStore
  | MaintenanceStore
  | PictureAttachments
  | PictureImportStore
  | AttachmentDelivery;

/** Every User store on one migrated database, which each test starts with empty. */
export function erasureDatabase() {
  let container: StartedPostgreSqlContainer;
  let sql: ReturnType<typeof postgres>;
  let runtime: ManagedRuntime.ManagedRuntime<Services, unknown>;
  const run = <A>(effect: Effect.Effect<A, unknown, Services>) => runtime.runPromise(effect);
  const now = new Date();

  beforeAll(async () => {
    container = await new PostgreSqlContainer('postgres:16-alpine').start();
    const databaseUrl = container.getConnectionUri().replace('localhost', '127.0.0.1');
    sql = postgres(databaseUrl);
    await migrate(drizzle(sql), { migrationsFolder: './drizzle' });
    const attachments = attachmentPostgresLayer({
      maxAttempts: 3,
      retryDelayMs: 1,
      leaseMs: 1000,
    });
    runtime = ManagedRuntime.make(
      Layer.mergeAll(
        erasureStoreLayer,
        profileStoreLayer(profilePolicy),
        eventStoreLayer(),
        pictureImportStoreLayer,
        pictureAttachmentsLayer.pipe(Layer.provideMerge(attachments))
      ).pipe(Layer.provide(databaseLayer({ databaseUrl })))
    );
  });
  beforeEach(async () => {
    await sql`truncate profiles, handle_claims, outbox_events, wallpaper_ownership, profile_erasures, erasure_receipts, deleted_wallpapers, picture_attachment_quarantine cascade`;
  });
  afterAll(async () => {
    await runtime?.dispose();
    await sql?.end();
    await container?.stop();
  });

  const create = (profileId: string, handle: string, imageUrl: string | null = null) =>
    run(
      ProfileStore.use((store) =>
        store.create({ profileId, handle, displayName: 'Ada', imageUrl, now })
      )
    );
  const erase = (profileId = 'owner') =>
    run(ErasureStore.use((store) => store.begin(profileId, now)));
  const attachments = <A>(use: (service: PictureAttachments) => Effect.Effect<A, unknown>) =>
    run(PictureAttachments.use(use));

  /** Every row of every table, so that a table added later is searched too. */
  async function rowsMentioning(value: string) {
    const tables = await sql<{ name: string }[]>`
      select table_name as name from information_schema.tables where table_schema = 'public'`;
    const found: Record<string, number> = {};
    for (const { name } of tables) {
      const [row] = await sql<{ count: number }[]>`
        select count(*)::int as count from ${sql(name)} t where t::text like ${`%${value}%`}`;
      if (row?.count) found[name] = row.count;
    }
    return found;
  }

  return {
    now,
    run,
    create,
    erase,
    attachments,
    rowsMentioning,
    sql: () => sql,
    runtime: () => runtime,
  };
}
