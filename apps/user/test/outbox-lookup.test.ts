import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { drizzle } from 'drizzle-orm/postgres-js';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import { Layer, ManagedRuntime } from 'effect';
import postgres from 'postgres';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { databaseLayer } from '../src/adapters/database/index.js';
import { attachmentPostgresLayer } from '../src/adapters/picture-attachments/store.js';
import {
  PictureAttachments,
  pictureAttachmentsLayer,
} from '../src/capabilities/picture-attachments/index.js';
import { drivenAdapterIntegrationTests } from './helpers/tags.js';

let container: StartedPostgreSqlContainer;
let sql: ReturnType<typeof postgres>;
let runtime: ManagedRuntime.ManagedRuntime<PictureAttachments, unknown>;
beforeAll(async () => {
  container = await new PostgreSqlContainer('postgres:16-alpine')
    .withCommand(['postgres', '-c', 'shared_preload_libraries=pg_stat_statements'])
    .start();
  const databaseUrl = container.getConnectionUri().replace('localhost', '127.0.0.1');
  sql = postgres(databaseUrl);
  await sql`create extension pg_stat_statements`;
  await migrate(drizzle(sql), { migrationsFolder: './drizzle' });
  runtime = ManagedRuntime.make(
    pictureAttachmentsLayer.pipe(
      Layer.provide(
        attachmentPostgresLayer({
          maxAttempts: 2,
          retryDelayMs: 1,
          leaseMs: 1000,
        })
      ),
      Layer.provide(databaseLayer({ databaseUrl }))
    )
  );
});
afterAll(async () => {
  await runtime?.dispose();
  await sql?.end();
  await container?.stop();
});

it(
  "does not scan other attachments' publications when starting an attachment",
  drivenAdapterIntegrationTests,
  async () => {
    await sql`insert into profiles(id,display_name,handle) values ('owner','Owner','owner')`;
    await sql`insert into handle_claims(handle,profile_id,kind) values ('owner','owner','profile')`;
    await sql`insert into picture_attachment_intents(id,profile_id,request_key,state)
      select 'other-' || n, 'owner', 'other-' || n, '{}' from generate_series(1,5000) n`;
    await sql`insert into picture_attachment_outbox(id,attachment_id,destination,event,status)
      select 'event-' || n, 'other-' || n, 'asset-create', '{}', 'published' from generate_series(1,5000) n`;
    await sql`analyze picture_attachment_outbox`;
    await sql`select pg_stat_statements_reset()`;
    const started = await runtime.runPromise(
      PictureAttachments.use((s) => s.begin({ profileId: 'owner' }, 'first', 1))
    );
    expect(started).toMatchObject({
      kind: 'attachment',
      attachment: { state: 'creating-asset', attentionRequired: false },
    });
    const [work] = await sql`select coalesce(sum(calls),0)::int as calls,
        coalesce(sum(shared_blks_hit + shared_blks_read),0)::int as blocks
      from pg_stat_statements
      where query like 'select "id", "status" from "picture_attachment_outbox"%'`;
    expect(work?.calls).toBeGreaterThan(0);
    // Sixteen 8-KiB pages per lookup allow index traversal but cannot cover 5,000 publications.
    expect(work?.blocks).toBeLessThanOrEqual(work?.calls * 16);
  }
);
