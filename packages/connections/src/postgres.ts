import type { Pool, PoolClient } from "pg";

const fatalSeverity = /^(?:FATAL|PANIC)$/;
const recoverableSeverity = /^ERROR$/;
const sqlStateCode = /^[A-Z0-9]{5}$/;
const fatalSqlState = /^(?:08[A-Z0-9]{3}|57P0[123])$/;
const transportErrorCode =
  /^(?:ECONNRESET|ECONNREFUSED|EPIPE|ETIMEDOUT|EHOSTUNREACH|ENETUNREACH|ERR_STREAM_WRITE_AFTER_END|ERR_SOCKET_CLOSED)$/;
// pg/lib/client.js constructs a plain Error('Query read timeout') with no code, no severity,
// no 'error' event, and leaves _queryable === true while the timed-out query stays in flight.
const queryReadTimeoutMessage = "Query read timeout";
const clientBooleanFields = ["_queryable", "_ending", "_ended", "_connectionError"] as const;
const streamBooleanFields = ["destroyed", "readableEnded", "writableEnded"] as const;

function isRecord(value: unknown): value is object {
  return typeof value === "object" && value !== null;
}

function readBoolean(target: unknown, property: string): boolean | undefined {
  if (!isRecord(target)) return undefined;
  const value: unknown = Reflect.get(target, property);
  return typeof value === "boolean" ? value : undefined;
}

function readString(target: unknown, property: string): string {
  if (!isRecord(target)) return "";
  const value: unknown = Reflect.get(target, property);
  return typeof value === "string" ? value : "";
}

function clientStream(client: PoolClient): unknown {
  const connection: unknown = Reflect.get(client, "connection");
  return isRecord(connection) ? Reflect.get(connection, "stream") : undefined;
}

function hasExpectedPgClientState(client: PoolClient): boolean {
  const stream = clientStream(client);
  return (
    clientBooleanFields.every((field) => readBoolean(client, field) !== undefined) &&
    streamBooleanFields.every((field) => readBoolean(stream, field) !== undefined)
  );
}

function isClientStateUnusable(client: PoolClient): boolean {
  if (
    readBoolean(client, "_queryable") === false ||
    readBoolean(client, "_ending") === true ||
    readBoolean(client, "_ended") === true ||
    readBoolean(client, "_connectionError") === true
  ) {
    return true;
  }
  const stream = clientStream(client);
  return streamBooleanFields.some((field) => readBoolean(stream, field) === true);
}

function someCauseFrame(cause: unknown, predicate: (frame: object) => boolean): boolean {
  const visited = new Set<unknown>();
  let current = cause;
  while (isRecord(current) && !visited.has(current)) {
    visited.add(current);
    if (predicate(current)) return true;
    current = Reflect.get(current, "cause");
  }
  return false;
}

function isUnusableErrorFrame(frame: object): boolean {
  const severity = readString(frame, "severity");
  const code = readString(frame, "code");
  const message = readString(frame, "message");
  return (
    fatalSeverity.test(severity) ||
    fatalSqlState.test(code) ||
    transportErrorCode.test(code) ||
    message === queryReadTimeoutMessage
  );
}

function isRecoverableSqlErrorFrame(frame: object): boolean {
  const severity = readString(frame, "severity");
  const code = readString(frame, "code");
  return recoverableSeverity.test(severity) && sqlStateCode.test(code) && !fatalSqlState.test(code);
}

/**
 * Reports whether a checked-out `pg` client must be discarded instead of returned to its pool.
 * Prefers `client`/socket state (`_queryable`, `_ending`, `_ended`, `_connectionError`,
 * `connection.stream.{destroyed,readableEnded,writableEnded}`) and structured error severity/codes.
 * Only `pg`'s plain `'Query read timeout'` falls back to message matching. If `pg`'s private state
 * fields are missing when a non-SQL error occurs, fails closed by returning `true`.
 */
export function isUnusablePostgresClient(client: PoolClient, cause?: unknown): boolean {
  if (isClientStateUnusable(client) || someCauseFrame(cause, isUnusableErrorFrame)) return true;
  if (cause !== undefined && !hasExpectedPgClientState(client)) {
    return !someCauseFrame(cause, isRecoverableSqlErrorFrame);
  }
  return false;
}

export interface PostgresCheckoutOptions {
  readonly signal?: AbortSignal;
  /** Runs once when `signal` aborts while checked out; awaited in `finally`. */
  readonly onAbort?: () => Promise<unknown> | undefined;
  /** Error thrown when `signal` is aborted before `work` runs. Defaults to `signal.reason`. */
  readonly onAborted?: () => Error;
  /** When true, throws an emitted client `'error'` even if `work` returned normally. */
  readonly failOnConnectionError?: boolean;
}

function throwIfAborted(signal: AbortSignal | undefined, onAborted?: () => Error): void {
  if (!signal?.aborted) return;
  throw onAborted ? onAborted() : signal.reason;
}

function attachAbortRelease(
  client: PoolClient,
  signal: AbortSignal | undefined,
  onAbort?: () => Promise<unknown> | undefined
) {
  let released = false;
  let abortedWork: Promise<unknown> | undefined;
  const abort = () => {
    if (released) return;
    released = true;
    abortedWork = onAbort?.();
    client.release(true);
  };
  signal?.addEventListener("abort", abort, { once: true });
  return {
    abort,
    async finalize(discard: boolean) {
      await abortedWork;
      signal?.removeEventListener("abort", abort);
      if (released) return;
      released = true;
      client.release(discard);
    },
  };
}

/**
 * Checks out one `PoolClient` for `work`, keeps an `'error'` listener attached until
 * `client.release(...)` restores `pg-pool`'s idle listener, discards the client on abort or
 * unusable session/transport failure, and returns healthy clients to the pool.
 */
export async function withPostgresClient<A>(
  pool: Pool,
  work: (client: PoolClient) => Promise<A>,
  options: PostgresCheckoutOptions = {}
): Promise<A> {
  const { signal, onAbort, onAborted, failOnConnectionError = false } = options;
  throwIfAborted(signal, onAborted);
  const client = await pool.connect();
  let connectionFailure: Error | undefined;
  let discard = false;
  const onError = (cause: Error) => {
    connectionFailure ??= cause;
  };
  client.on("error", onError);
  const checkout = attachAbortRelease(client, signal, onAbort);
  try {
    if (signal?.aborted) {
      checkout.abort();
      throwIfAborted(signal, onAborted);
    }
    const result = await work(client);
    if (failOnConnectionError && connectionFailure !== undefined) {
      throw connectionFailure;
    }
    return result;
  } catch (cause) {
    discard = isUnusablePostgresClient(client, cause);
    throw cause;
  } finally {
    await checkout.finalize(
      discard || connectionFailure !== undefined || isClientStateUnusable(client)
    );
    // Release restores pg-pool's idle listener before removing our checkout listener.
    client.off("error", onError);
  }
}
