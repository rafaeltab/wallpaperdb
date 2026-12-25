import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { drizzle } from 'drizzle-orm/postgres-js';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import { Layer, ManagedRuntime } from 'effect';
import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { databaseLayer } from '../src/adapters/database/index.js';
import { eventStoreLayer } from '../src/adapters/events/index.js';
import { MaintenanceStore } from '../src/capabilities/maintenance/index.js';
import { rowsContaining } from './helpers/database.js';
import { drivenAdapterIntegrationTests } from './helpers/tags.js';

describe('deleted Wallpapers in PostgreSQL', drivenAdapterIntegrationTests, () => {
  let container: StartedPostgreSqlContainer;
  let sql: ReturnType<typeof postgres>;
  let runtime: ManagedRuntime.ManagedRuntime<MaintenanceStore, unknown>;
  const now = new Date();
  beforeAll(async () => {
    container = await new PostgreSqlContainer('postgres:16-alpine').start();
    const databaseUrl = container.getConnectionUri().replace('localhost', '127.0.0.1');
    sql = postgres(databaseUrl);
    await migrate(drizzle(sql), { migrationsFolder: './drizzle' });
    runtime = ManagedRuntime.make(
      eventStoreLayer().pipe(Layer.provide(databaseLayer({ databaseUrl })))
    );
  });
  beforeEach(async () => {
    await sql`truncate wallpaper_ownership, deleted_wallpapers`;
  });
  afterAll(async () => {
    await runtime?.dispose();
    await sql?.end();
    await container?.stop();
  });

  const own = (wallpaperId: string, profileId = 'owner') =>
    runtime.runPromise(
      MaintenanceStore.use((store) => store.recordWallpaperOwnership({ wallpaperId, profileId }))
    );
  const remove = (wallpaperId: string, at = now) =>
    runtime.runPromise(
      MaintenanceStore.use((store) => store.removeWallpaperOwnership(wallpaperId, at))
    );
  const forget = (cutoff: Date) =>
    runtime.runPromise(MaintenanceStore.use((store) => store.forgetDeletedWallpapers(cutoff)));
  const owned = async () =>
    (await sql`select wallpaper_id from wallpaper_ownership order by wallpaper_id`).map(
      (row) => row.wallpaper_id
    );

  it('removes the ownership for good, whichever arrives first, and keeps no contributor', async () => {
    await own('wp_kept');
    await own('wp_deleted');
    await remove('wp_deleted');
    await remove('wp_early');
    for (const wallpaperId of ['wp_deleted', 'wp_early']) await own(wallpaperId);
    expect(await owned()).toEqual(['wp_kept']);
    expect(await rowsContaining(sql, 'wp_deleted')).toEqual({ deleted_wallpapers: 1 });
    expect(await rowsContaining(sql, 'owner')).toEqual({ wallpaper_ownership: 1 });
  });

  it('never restores the ownership when publication and deletion compete', async () => {
    for (let round = 0; round < 20; round++)
      await Promise.all([own(`wp_${round}`), remove(`wp_${round}`)]);
    expect(await owned()).toEqual([]);
  });

  it('forgets a deletion only after its latest notice expired', async () => {
    const later = new Date(now.getTime() + 1);
    await remove('wp_deleted');
    await remove('wp_deleted', later);
    await forget(now);
    await own('wp_deleted');
    expect(await owned()).toEqual([]);
    await forget(later);
    expect(await rowsContaining(sql, 'wp_deleted')).toEqual({});
  });
});
