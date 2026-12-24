import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { drivenAdapterIntegrationTests } from './helpers/tags.js';

describe(
  'Migration 0033 retiring legacy Profile picture catalog',
  drivenAdapterIntegrationTests,
  () => {
    let container: StartedPostgreSqlContainer;

    beforeAll(async () => {
      container = await new PostgreSqlContainer('postgres:16-alpine').start();
    }, 60000);

    afterAll(async () => {
      await container?.stop();
    });

    it('migrates a populated pre-0033 database cleanly while preserving owned Asset tables', async () => {
      const client = new Client({ connectionString: container.getConnectionUri() });
      const pre0033Dir = await mkdtemp(join(tmpdir(), 'asset-pre-0033-'));
      try {
        await cp('./drizzle', pre0033Dir, { recursive: true });
        const journalPath = join(pre0033Dir, 'meta', '_journal.json');
        const journal = JSON.parse(await readFile(journalPath, 'utf8'));
        const retiring = journal.entries.findIndex((entry: { tag: string }) =>
          entry.tag.startsWith('0033_')
        );
        journal.entries = journal.entries.slice(0, retiring);
        await writeFile(journalPath, JSON.stringify(journal, null, 2));

        await client.connect();
        await migrate(drizzle(client), { migrationsFolder: pre0033Dir });
        await client.query(
          `INSERT INTO profile_picture_assets (id, profile_id, storage_bucket, storage_key, mime_type, width, height, file_size_bytes)
         VALUES ('pic-1', 'profile-1', 'profile-pictures', 'profile-1/pic-1.webp', 'image/webp', 512, 512, 512)`
        );
        await client.query(
          `INSERT INTO profile_picture_heads (profile_id, version, picture_id)
         VALUES ('profile-1', 2, 'pic-1')`
        );
        await client.query(
          `INSERT INTO catalog_processed (source, occurrence_id) VALUES ('users', 'occ-1')`
        );
        await client.query(
          `INSERT INTO owned_assets (id, application_id, asset_type, owner_namespace, owner_subject)
         VALUES ('asset_1', 'user', 'picture', 'clerk', 'user_1')`
        );

        await migrate(drizzle(client), { migrationsFolder: './drizzle' });

        const dropped = await client.query(
          `SELECT to_regclass('public.profile_picture_assets') AS profile_picture_assets,
                to_regclass('public.profile_picture_heads') AS profile_picture_heads,
                to_regclass('public.catalog_processed') AS catalog_processed`
        );
        expect(dropped.rows[0]).toEqual({
          profile_picture_assets: null,
          profile_picture_heads: null,
          catalog_processed: null,
        });
        expect((await client.query('SELECT id FROM owned_assets')).rows).toEqual([
          { id: 'asset_1' },
        ]);
      } finally {
        await client.end().catch(() => undefined);
        await rm(pre0033Dir, { recursive: true, force: true });
      }
    });
  }
);
