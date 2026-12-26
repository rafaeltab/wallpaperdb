import { PostgreSqlContainer } from '@testcontainers/postgresql';
import { sql } from 'drizzle-orm';
import { ManagedRuntime } from 'effect';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Database, databaseLayer } from '../src/adapters/database/index.js';
import { drivenAdapterIntegrationTests } from './helpers/tags.js';

describe('User database lifetime', drivenAdapterIntegrationTests, () => {
  let container: Awaited<ReturnType<PostgreSqlContainer['start']>>;
  let observer: Client;
  beforeAll(async () => {
    container = await new PostgreSqlContainer('postgres:16-alpine').start();
    observer = new Client({ connectionString: container.getConnectionUri() });
    await observer.connect();
    await migrate(drizzle(observer), { migrationsFolder: './drizzle' });
  });
  afterAll(async () => {
    await observer?.end();
    await container?.stop();
  });
  it('cancels an active query and releases its connection before the next operation', async () => {
    const runtime = ManagedRuntime.make(
      databaseLayer({ databaseUrl: container.getConnectionUri() })
    );
    const database = await runtime.runPromise(Database);
    const controller = new AbortController();
    const pending = database.run((db) => db.execute(sql`select pg_sleep(60)`), controller.signal);
    const result = pending.then(
      () => 'completed',
      () => 'cancelled'
    );
    try {
      await expect
        .poll(async () => {
          const result = await observer.query(
            "select count(*)::int as count from pg_stat_activity where query='select pg_sleep(60)' and state='active'"
          );
          return result.rows[0].count;
        })
        .toBe(1);
      controller.abort();
      expect(await result).toBe('cancelled');
      await expect
        .poll(async () => {
          const result = await observer.query(
            "select count(*)::int as count from pg_stat_activity where query='select pg_sleep(60)' and state='active'"
          );
          return result.rows[0].count;
        })
        .toBe(0);
      expect(await runtime.runPromise(Database.use((db) => db.check))).toBe(true);
    } finally {
      controller.abort();
      await result;
      await runtime.dispose();
    }
  });
  it('fails only the current operation when its connection is lost between queries', async () => {
    const runtime = ManagedRuntime.make(
      databaseLayer({ databaseUrl: container.getConnectionUri() })
    );
    const database = await runtime.runPromise(Database);
    try {
      const operation = database.run(async (db) => {
        const backend = await db.execute<{ pid: number }>(sql`select pg_backend_pid() as pid`);
        const pid = backend.rows[0]?.pid;
        await observer.query('select pg_terminate_backend($1)', [pid]);
        await expect
          .poll(async () => {
            const result = await observer.query('select 1 from pg_stat_activity where pid=$1', [
              pid,
            ]);
            return result.rowCount;
          })
          .toBe(0);
        await db.execute(sql`select 1`);
      }, new AbortController().signal);
      await expect(operation).rejects.toThrow();
      expect(await runtime.runPromise(Database.use((db) => db.check))).toBe(true);
    } finally {
      await runtime.dispose();
    }
  });
  it('discards a connection terminated during an active query so the next health check succeeds', async () => {
    const runtime = ManagedRuntime.make(
      databaseLayer({ databaseUrl: container.getConnectionUri() })
    );
    const database = await runtime.runPromise(Database);
    try {
      let pid: number | undefined;
      const operation = database.run(async (db) => {
        const backend = await db.execute<{ pid: number }>(sql`select pg_backend_pid() as pid`);
        pid = backend.rows[0]?.pid;
        await db.execute(sql`select pg_sleep(60)`);
      }, new AbortController().signal);
      const outcome = operation.then(
        () => 'completed',
        () => 'failed'
      );
      await expect
        .poll(async () => {
          if (pid === undefined) return 0;
          const result = await observer.query(
            "select count(*)::int as count from pg_stat_activity where pid=$1 and query='select pg_sleep(60)' and state='active'",
            [pid]
          );
          return result.rows[0].count;
        })
        .toBe(1);
      await observer.query('select pg_terminate_backend($1)', [pid]);
      expect(await outcome).toBe('failed');
      expect(await runtime.runPromise(Database.use((db) => db.check))).toBe(true);
    } finally {
      await runtime.dispose();
    }
  });
  it('reuses a pooled connection across healthy operations', async () => {
    const runtime = ManagedRuntime.make(
      databaseLayer({ databaseUrl: container.getConnectionUri() })
    );
    const database = await runtime.runPromise(Database);
    try {
      const readPid = () =>
        database.run(async (db) => {
          const backend = await db.execute<{ pid: number }>(sql`select pg_backend_pid() as pid`);
          return backend.rows[0]?.pid;
        }, new AbortController().signal);
      const first = await readPid();
      const second = await readPid();
      expect(first).toBeTypeOf('number');
      expect(second).toBe(first);
    } finally {
      await runtime.dispose();
    }
  });
  it('keeps the pooled connection after an ordinary query error or caller error', async () => {
    const runtime = ManagedRuntime.make(
      databaseLayer({ databaseUrl: container.getConnectionUri() })
    );
    const database = await runtime.runPromise(Database);
    try {
      const readPid = () =>
        database.run(async (db) => {
          const backend = await db.execute<{ pid: number }>(sql`select pg_backend_pid() as pid`);
          return backend.rows[0]?.pid;
        }, new AbortController().signal);
      const pid = await readPid();

      await expect(
        database.run((db) => db.execute(sql`select 1 / 0`), new AbortController().signal)
      ).rejects.toThrow();
      expect(await readPid()).toBe(pid);

      await expect(
        database.run(
          (db) =>
            db.transaction(async (tx) => {
              await tx.execute(sql`select 1 / 0`);
            }),
          new AbortController().signal
        )
      ).rejects.toThrow();
      expect(await readPid()).toBe(pid);

      await expect(
        database.run(async () => {
          throw new Error('caller validation failure');
        }, new AbortController().signal)
      ).rejects.toThrow('caller validation failure');
      expect(await readPid()).toBe(pid);
    } finally {
      await runtime.dispose();
    }
  });
});
