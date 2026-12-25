import { PostgreSqlContainer } from '@testcontainers/postgresql';
import { drizzle } from 'drizzle-orm/node-postgres';
import { Effect, ManagedRuntime } from 'effect';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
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
  const connect = () =>
    ManagedRuntime.make(CatalogPostgresLayer({ databaseUrl: container.getConnectionUri() }));
  const open = async (variantBucket: string | null) => {
    const rows = drizzle(database.pool);
    await rows.insert(wallpapers).values(contractWallpaper);
    await rows
      .insert(variants)
      .values({ ...contractVariant, storageBucket: variantBucket, fileSizeBytes: 100 });
    const runtime = connect();
    return { port: await runtime.runPromise(Catalog), close: () => runtime.dispose() };
  };

  describe('for a variant with its own bucket', () => {
    rememberedGeometryContract({}, () => open(contractVariant.storageBucket));
  });
  describe('for a legacy variant in its parent bucket', () => {
    rememberedGeometryContract({}, () => open(null));
  });

  const valid = { version: 1, width: 800, height: 1200, requiresOrientation: true };
  const { version: _version, ...geometry } = valid;
  const read = (port: Catalog) =>
    Effect.runPromise(
      Effect.all([
        port.findWallpaper(contractWallpaper.id),
        port.findSmallestVariant(contractWallpaper.id, 1, 1),
      ])
    ).then((entries) => entries.map((entry) => entry?.inspectedGeometry));
  const store = async (value: unknown) => {
    for (const table of ['wallpapers', 'variants'])
      await database.pool.query(`UPDATE ${table} SET inspected_geometry = $1::jsonb`, [
        JSON.stringify(value),
      ]);
  };

  it('reads geometry stored by the current version', async () => {
    const { port, close } = await open(null);
    try {
      await store(valid);
      expect(await read(port)).toEqual([geometry, geometry]);
    } finally {
      await close();
    }
  });
  it.each([
    ['no version', geometry],
    ['an older version', { ...valid, version: 0 }],
    ['a newer version', { ...valid, version: 2 }],
    ['a missing field', { version: 1, width: 800, height: 1200 }],
    ['a text dimension', { ...valid, width: '800' }],
    ['a zero dimension', { ...valid, height: 0 }],
    ['a fractional dimension', { ...valid, height: 1.5 }],
    ['an unknown field', { ...valid, rotated: true }],
    ['JSON null', null],
    ['another shape', [800, 1200]],
  ])('treats stored geometry with %s as never inspected, then replaces it', async (_, value) => {
    const { port, close } = await open(contractVariant.storageBucket);
    try {
      await store(value);
      expect(await read(port)).toEqual([null, null]);
      await Effect.runPromise(
        Effect.all([
          port.rememberGeometry({ ...contractWallpaper, source: 'original' }, geometry),
          port.rememberGeometry({ ...contractVariant, source: 'variant' }, geometry),
        ])
      );
      expect(await read(port)).toEqual([geometry, geometry]);
    } finally {
      await close();
    }
  });
  it('settles replicas that write and read the same rows at the same time', async () => {
    const first = await open(null);
    const second = connect();
    try {
      const ports = [first.port, await second.runPromise(Catalog)];
      const seen = await Promise.all(
        Array.from({ length: 40 }, async (_, turn) => {
          const port = ports[turn % 2] ?? first.port;
          await Effect.runPromise(
            Effect.all(
              [
                port.rememberGeometry({ ...contractWallpaper, source: 'original' }, geometry),
                port.rememberGeometry({ ...contractVariant, source: 'variant' }, geometry),
              ],
              { concurrency: 'unbounded' }
            )
          );
          return read(port);
        })
      );
      expect(seen).toEqual(Array.from({ length: 40 }, () => [geometry, geometry]));
    } finally {
      await second.dispose();
      await first.close();
    }
  });
});
