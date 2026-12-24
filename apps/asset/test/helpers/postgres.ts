import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { Pool } from 'pg';

/**
 * Opens a pool whose `close` waits for every connection to close. `Pool.end()` resolves while idle
 * connections are still closing, so stopping PostgreSQL right after it can fail them with 57P01.
 */
export function openPool(connectionString: string) {
  const pool = new Pool({ connectionString });
  const disconnects = new Set<Promise<void>>();
  pool.on('connect', (client) => {
    const disconnected = new Promise<void>((resolve) => {
      client.once('end', () => {
        disconnects.delete(disconnected);
        resolve();
      });
    });
    disconnects.add(disconnected);
  });
  return {
    pool,
    close: async () => {
      await pool.end();
      await Promise.all(disconnects);
    },
  };
}

/** Applies Asset's migrations, by default all of them. */
export const migrateAsset = (pool: Pool, migrationsFolder = './drizzle') =>
  migrate(drizzle(pool), { migrationsFolder });

/** Leaves the Asset row as deletion does, for tests that need no other effect of deletion. */
export const markDeleted = (pool: Pool, assetId: string) =>
  pool.query('UPDATE owned_assets SET deleted_at = now(), owner_subject = NULL WHERE id = $1', [
    assetId,
  ]);

/** Every row that mentions `text`, by table, so a copy nobody thought of fails the test. */
export async function mentions(database: Pool, text: string) {
  const { rows: tables } = await database.query<{ name: string }>(
    "SELECT table_name AS name FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE' ORDER BY table_name"
  );
  const found: Record<string, number> = {};
  for (const { name } of tables) {
    const { rows } = await database.query<{ count: number }>(
      `SELECT count(*)::int AS count FROM "${name}" AS entry WHERE strpos(to_jsonb(entry)::text, $1) > 0`,
      [text]
    );
    if (rows[0]?.count) found[name] = rows[0].count;
  }
  return found;
}
