import { PostgreSqlContainer } from '@testcontainers/postgresql';
import { drizzle } from 'drizzle-orm/node-postgres';
import { ManagedRuntime } from 'effect';
import { afterAll, beforeAll, beforeEach, describe } from 'vitest';
import { CatalogPostgresLayer } from '../src/adapters/catalog/index.js';
import { Catalog } from '../src/capabilities/delivery/index.js';
import { variants, wallpapers } from '../src/db/schema.js';
import {
  contractVariant,
  contractWallpaper,
  rememberedGeometryContract,
} from './contracts/delivery-catalog.js';
import { migrateAsset, openPool } from './helpers/postgres.js';
import { drivenAdapterIntegrationTests } from './helpers/tags.js';

describe('PostgreSQL remembered geometry', drivenAdapterIntegrationTests, () => {
  let container: Awaited<ReturnType<PostgreSqlContainer['start']>>;
  let database: ReturnType<typeof openPool>;
  beforeAll(async () => {
    container = await new PostgreSqlContainer('postgres:16-alpine').start();
    database = openPool(container.getConnectionUri());
    await migrateAsset(database.pool);
  });
  beforeEach(async () => {
    await database.pool.query('TRUNCATE variants, wallpapers');
  });
  afterAll(async () => {
    await database?.close();
    await container?.stop();
  });
  const open = async (variantBucket: string | null) => {
    const rows = drizzle(database.pool);
    await rows.insert(wallpapers).values(contractWallpaper);
    await rows
      .insert(variants)
      .values({ ...contractVariant, storageBucket: variantBucket, fileSizeBytes: 100 });
    const runtime = ManagedRuntime.make(
      CatalogPostgresLayer({ databaseUrl: container.getConnectionUri() })
    );
    return { port: await runtime.runPromise(Catalog), close: () => runtime.dispose() };
  };

  describe('for a variant with its own bucket', () => {
    rememberedGeometryContract({}, () => open(contractVariant.storageBucket));
  });
  describe('for a legacy variant in its parent bucket', () => {
    rememberedGeometryContract({}, () => open(null));
  });
});
