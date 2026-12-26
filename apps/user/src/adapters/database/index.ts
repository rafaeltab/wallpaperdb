import { drizzle } from 'drizzle-orm/node-postgres';
import { Context, Effect, Layer, Schema } from 'effect';
import { Pool, type PoolClient } from 'pg';
import { z } from 'zod';
import * as schema from '../../db/schema.js';
import type { DatabaseClient as Client } from './types.js';
export interface Database {
  /** A leased connection belongs to this operation until completion. Aborting
   * destroys it, rolling back an open transaction. COMMIT may be ambiguous. */
  run<A>(operation: (db: Client) => Promise<A>, signal: AbortSignal): Promise<A>;
  readonly check: Effect.Effect<boolean>;
}
export const Database = Context.Service<Database>('wallpaperdb.user.database.Database');
class DatabaseUnavailable extends Schema.TaggedError<DatabaseUnavailable>()('DatabaseUnavailable', {
  cause: Schema.Defect(),
}) {}

const driverDiagnostic = z.object({ code: z.string().regex(/^[A-Z0-9]{5}$/) });
const causalError = z.object({ cause: z.unknown() });
const connectionErrorShape = z.object({
  severity: z.string().optional(),
  code: z.string().optional(),
  message: z.string().optional(),
});
const fatalSeverity = /^(?:FATAL|PANIC)$/;
const fatalSqlState = /^(?:08[A-Z0-9]{3}|57P0[123])$/;
const transportErrorCode =
  /^(?:ECONNRESET|ECONNREFUSED|EPIPE|ETIMEDOUT|EHOSTUNREACH|ENETUNREACH|ERR_STREAM_WRITE_AFTER_END|ERR_SOCKET_CLOSED)$/;
const pgConnectionMessage =
  /^(?:Connection terminated(?: unexpectedly)?|Client (?:has encountered a connection error|was closed) and is not queryable|Query read timeout|timeout expired|Received unexpected (?:commandComplete|parseComplete) message from backend\.)$/;

function isUnusableErrorFrame(cause: unknown): boolean {
  const parsed = connectionErrorShape.safeParse(cause);
  if (!parsed.success) return false;
  const { severity = '', code = '', message = '' } = parsed.data;
  return (
    fatalSeverity.test(severity) ||
    fatalSqlState.test(code) ||
    transportErrorCode.test(code) ||
    pgConnectionMessage.test(message)
  );
}

function isUnusableConnectionError(cause: unknown): boolean {
  const visited = new Set<unknown>();
  let current = cause;
  while (!visited.has(current)) {
    visited.add(current);
    if (isUnusableErrorFrame(current)) return true;
    const wrapped = causalError.safeParse(current);
    if (!wrapped.success) return false;
    current = wrapped.data.cause;
  }
  return false;
}

/** Vendor exception messages, details and SQL parameters can contain private data. */
export function databaseDiagnostic(cause: unknown): { sqlState?: string } {
  const visited = new Set<unknown>();
  let current = cause;
  while (!visited.has(current)) {
    visited.add(current);
    const driver = driverDiagnostic.safeParse(current);
    if (driver.success) return { sqlState: driver.data.code };
    const wrapped = causalError.safeParse(current);
    if (!wrapped.success) return {};
    current = wrapped.data.cause;
  }
  return {};
}

async function withConnection<A>(
  pool: Pool,
  cancellationPool: Pool,
  operation: (db: Client) => Promise<A>,
  signal: AbortSignal
): Promise<A> {
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(15_000)]);
  deadline.throwIfAborted();
  const client: PoolClient = await pool.connect();
  let connectionLost = false;
  // The pool stops listening while a client is checked out. A connection lost between
  // queries must fail the next one, not crash the process, and be discarded on release.
  const recordConnectionLoss = () => {
    connectionLost = true;
  };
  client.on('error', recordConnectionLoss);
  let released = false;
  let discard = false;
  let backendPid: number | undefined;
  let cancelled: Promise<unknown> | undefined;
  const abort = () => {
    if (!released) {
      released = true;
      // Closing a TCP socket alone does not interrupt a server-side query such
      // as pg_sleep. Use a separate bounded connection to stop the backend.
      if (backendPid !== undefined)
        cancelled = cancellationPool
          .query('select pg_terminate_backend($1)', [backendPid])
          .catch(() => undefined);
      client.release(true);
    }
  };
  deadline.addEventListener('abort', abort, { once: true });
  try {
    if (deadline.aborted) {
      abort();
      deadline.throwIfAborted();
    }
    const backend = await client.query<{ pid: number }>('select pg_backend_pid() as pid');
    backendPid = backend.rows[0]?.pid;
    deadline.throwIfAborted();
    return await operation(drizzle(client, { schema }));
  } catch (cause) {
    discard = isUnusableConnectionError(cause);
    throw cause;
  } finally {
    await cancelled;
    deadline.removeEventListener('abort', abort);
    if (!released) {
      released = true;
      client.release(discard || connectionLost);
    }
    // Release restores pg-pool's idle listener before removing our checkout listener.
    client.off('error', recordConnectionLoss);
  }
}

export const databaseLayer = (config: { readonly databaseUrl: string }) =>
  Layer.effect(
    Database,
    Effect.gen(function* () {
      const cancellationPool = yield* Effect.acquireRelease(
        Effect.sync(
          () =>
            new Pool({
              connectionString: config.databaseUrl,
              max: 2,
              connectionTimeoutMillis: 2_000,
              query_timeout: 2_000,
              statement_timeout: 2_000,
              application_name: 'wallpaperdb-user-cancellation',
            })
        ),
        (pool) => Effect.promise(() => pool.end())
      );
      cancellationPool.on('error', () => {});
      const pool = yield* Effect.acquireRelease(
        Effect.sync(
          () =>
            new Pool({
              connectionString: config.databaseUrl,
              connectionTimeoutMillis: 5_000,
              idleTimeoutMillis: 10_000,
              statement_timeout: 15_000,
              max: 10,
              application_name: 'wallpaperdb-user',
            })
        ),
        (pool) => Effect.promise(() => pool.end())
      );
      // Idle socket errors must not crash the process; each operation reports its
      // own technical failure and the health probe detects unavailability.
      pool.on('error', () => {});
      const run = <A>(operation: (db: Client) => Promise<A>, signal: AbortSignal) =>
        withConnection(pool, cancellationPool, operation, signal);
      const check = Effect.tryPromise({
        try: (signal) =>
          run(async (db) => {
            await db.execute('select 1');
          }, signal),
        catch: (cause) => new DatabaseUnavailable({ cause }),
      }).pipe(Effect.match({ onSuccess: () => true, onFailure: () => false }));
      yield* Effect.tryPromise({
        try: (signal) =>
          run(async (db) => {
            await db.execute('select 1');
          }, signal),
        catch: (cause) => new DatabaseUnavailable({ cause }),
      });
      return Database.of({ run, check });
    })
  );

export {
  addErasureCommands,
  announceDeletion,
  erasureCommandId,
  eraseProfile,
  isProfileErased,
  lockProfileIdentity,
} from './profile-erasure.js';
export {
  fencePendingAttachment,
  isPendingAttachment,
  persistAttachment,
  reconcileAttention,
  selectedAttachment,
} from './attachment-transactions.js';
export { endPictureImport } from './picture-imports.js';
export {
  activeProfileAliases,
  appendProfileEvent,
  currentTrace,
  type ProfileEventTraceMetadata,
  ProfileInvariant,
  publicProfiles,
} from './profile-events.js';
export type { DatabaseTransaction } from './types.js';
