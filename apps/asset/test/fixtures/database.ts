import { Pool } from 'pg';
import { migrateAsset } from '../helpers/postgres.js';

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
    await migrateAsset(database);
  } finally {
    await database.end();
  }
  return uri.toString();
}
