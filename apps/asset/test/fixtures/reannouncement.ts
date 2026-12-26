import { randomUUID } from 'node:crypto';
import { PostgreSqlContainer } from '@testcontainers/postgresql';
import { ManagedRuntime } from 'effect';
import type { Pool } from 'pg';
import { reannouncementPostgresLayer } from '../../src/adapters/announcements/index.js';
import { Reannouncement } from '../../src/capabilities/announcements/index.js';
import { migrateAsset, openPool } from '../helpers/postgres.js';
import { announcingAssets } from './announcements.js';
import { activateAs } from './authority.js';

type Support = NonNullable<Parameters<typeof announcingAssets>[2]>;

/** Service processes with their own processing support over one fresh population of Assets. */
async function population(pool: Pool, databaseUrl: string, releases: (() => Promise<unknown>)[]) {
  const database = { getConnectionUri: () => databaseUrl };
  await activateAs(database, 'revision-1');
  /** Starts a process, which makes its support the announced one. */
  const start = async (
    support: Support = {},
    { configuration = 'revision-1', leaseMs = 60000, maxPending = 1000 } = {}
  ) => {
    const process = await announcingAssets(pool, databaseUrl, support, configuration);
    const runtime = ManagedRuntime.make(
      reannouncementPostgresLayer({ databaseUrl, configuration, leaseMs, maxPending, ...support })
    );
    releases.push(async () => {
      await runtime.dispose();
      await process.close();
    });
    await runtime.runPromise(Reannouncement.use((port) => port.start));
    const advance = (limit = 100) =>
      runtime.runPromise(Reannouncement.use((port) => port.advance(limit)));
    return {
      ...process,
      advance,
      finished: () => runtime.runPromise(Reannouncement.use((port) => port.finished)),
      finish: async () => {
        while ((await advance()) > 0);
      },
      /** An Asset whose one accepted Source is inspected and announced. */
      createInspected: async () => {
        const id = await process.create();
        await process.sources.accept(id, id, { operation: 'add' }, '0');
        await process.inspect();
        return id;
      },
    };
  };
  return { pool, databaseUrl, start, activate: (as: string) => activateAs(database, as) };
}
export type Population = Awaited<ReturnType<typeof population>>;

/** One PostgreSQL server that gives every test its own migrated database. */
export async function populations() {
  const container = await new PostgreSqlContainer('postgres:16-alpine').start();
  const admin = openPool(container.getConnectionUri());
  const uri = (name: string) => {
    const url = new URL(container.getConnectionUri());
    url.pathname = `/${name}`;
    return url.toString();
  };
  await admin.pool.query('CREATE DATABASE migrated');
  const template = openPool(uri('migrated'));
  await migrateAsset(template.pool);
  await template.close();
  return {
    use: async (test: (population: Population) => Promise<void>) => {
      const name = `population_${randomUUID().replaceAll('-', '')}`;
      await admin.pool.query(`CREATE DATABASE ${name} TEMPLATE migrated`);
      const { pool, close } = openPool(uri(name));
      const releases: (() => Promise<unknown>)[] = [close];
      try {
        await test(await population(pool, uri(name), releases));
      } finally {
        for (const release of releases.reverse()) await release();
      }
    },
    stop: async () => {
      await admin.close();
      await container.stop();
    },
  };
}
