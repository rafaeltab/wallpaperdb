import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { Pool } from 'pg';

export const migrateDatabase = (pool: Pool) =>
  migrate(drizzle(pool), { migrationsFolder: './drizzle' });

/** Creates an empty, migrated database beside the container's own and returns its URI. */
export async function createMigratedDatabase(
  container: { getConnectionUri(): string },
  name: string
) {
  const server = new Pool({ connectionString: container.getConnectionUri() });
  try {
    await server.query(`CREATE DATABASE ${name}`);
  } finally {
    await server.end();
  }
  const uri = new URL(container.getConnectionUri());
  uri.pathname = `/${name}`;
  const database = new Pool({ connectionString: uri.toString() });
  try {
    await migrateDatabase(database);
  } finally {
    await database.end();
  }
  return uri.toString();
}
