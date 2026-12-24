import { logs, SeverityNumber } from '@opentelemetry/api-logs';
import { Effect } from 'effect';
import { Pool, type PoolConfig } from 'pg';

/** Idle connection errors must not crash the process; operations report their own failures. */
export const databasePool = (connectionString: string, owner: string, limits: PoolConfig = {}) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const pool = new Pool({
        connectionString,
        max: 4,
        connectionTimeoutMillis: 5000,
        statement_timeout: 10000,
        ...limits,
      });
      pool.on('error', (cause) =>
        logs.getLogger(owner).emit({
          severityNumber: SeverityNumber.ERROR,
          body: 'Wallpaper idle database connection failed',
          attributes: { 'error.type': cause.name, 'error.message': cause.message },
        })
      );
      return pool;
    }),
    (pool) => Effect.promise(() => pool.end())
  );
