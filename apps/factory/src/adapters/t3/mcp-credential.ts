import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { chmod, mkdir, open, readFile, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { T3AdapterError } from './errors.js';
import { z } from 'zod';
import type { McpSessionIssuer } from './mcp-session.js';
import { T3RuntimeUnavailable } from './runtime.js';

/** The authorization header source for every T3 MCP call. */
export interface McpAuthorization {
  /** The current `Bearer …` header, issuing or renewing it when needed. */
  current(signal?: AbortSignal): Promise<string>;
  /** Called after the endpoint rejected `header`; returns a replacement to retry once. */
  rejected(header: string, signal?: AbortSignal): Promise<string | undefined>;
  /** Records whether an authenticated call succeeded, for health. */
  observed(authenticated: boolean): void;
  health(): McpAuthenticationHealth;
}
export type McpAuthenticationHealth = { state: 'ok' } | { state: 'failing'; since: number };

export class MissingMcpAuthorization extends Error {}
/** Session issuing is unavailable; this does not prove that access was denied. */
export class McpCredentialUnavailable extends Error {}

function healthTracker(now: () => number) {
  let failingSince: number | undefined;
  return {
    observed(authenticated: boolean) {
      if (authenticated) failingSince = undefined;
      else failingSince ??= now();
    },
    health(): McpAuthenticationHealth {
      return failingSince === undefined
        ? { state: 'ok' }
        : { state: 'failing', since: failingSince };
    },
  };
}

/** An operator-managed file holding the complete authorization header. It is never reissued. */
export function fileMcpAuthorization(path: string, now: () => number = Date.now): McpAuthorization {
  return {
    ...healthTracker(now),
    async current(signal) {
      signal?.throwIfAborted();
      // Check the opened handle. A pipe at this path must not wait for a writer.
      const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
      try {
        if (!(await file.stat()).isFile())
          throw new MissingMcpAuthorization('T3 MCP authorization must be a regular file');
        const authorization = (await file.readFile({ encoding: 'utf8', signal })).trim();
        if (!authorization) throw new MissingMcpAuthorization('T3 MCP authorization file is empty');
        return authorization;
      } finally {
        await file.close();
      }
    },
    rejected: async () => undefined,
  };
}

const stored = z.object({
  clientId: z.string().min(1),
  token: z.string().min(1),
  expiresAt: z.number().int(),
  issuedAt: z.number().int().optional(),
});
type Session = z.infer<typeof stored>;
const renewalWindow = 86400000;
/** Issuing waits this long after a failure, or before reissuing a session it just issued. */
const retryAfter = 60000;

/**
 * Factory's own MCP session, stored privately in `directory`. It is reissued a day before
 * expiry and once after the endpoint rejects it; the replaced session is revoked.
 */
export function managedMcpAuthorization(config: {
  directory: string;
  endpoint: string;
  authBaseDir?: string;
  issuer: McpSessionIssuer;
  report: (error: unknown) => void;
  now?: () => number;
}): McpAuthorization {
  const now = config.now ?? Date.now;
  const tracker = healthTracker(now);
  const file = join(config.directory, 'session');
  const identity = { endpoint: config.endpoint, authBaseDir: config.authBaseDir ?? '' };
  let session: Session | null | undefined;
  let pending: Promise<Session> | undefined;
  let failedAt: number | undefined;
  // An unavailable T3 runtime is reported through /health on its own, not as an MCP
  // authentication failure.
  let failedByRuntime = false;
  let lastIssuedAt: number | undefined;

  const load = async () => {
    try {
      return stored
        .extend({
          endpoint: z.literal(identity.endpoint),
          authBaseDir: z.literal(identity.authBaseDir),
        })
        .parse(JSON.parse(await readFile(file, 'utf8')));
    } catch {
      return null;
    }
  };
  const save = async (value: Session) => {
    const temporary = join(config.directory, `.session-${randomUUID()}`);
    try {
      const descriptor = await open(temporary, 'wx', 0o600);
      try {
        await descriptor.writeFile(JSON.stringify({ ...value, ...identity }));
        await descriptor.sync();
      } finally {
        await descriptor.close();
      }
      await rename(temporary, file);
      const directory = await open(config.directory, 'r');
      try {
        await directory.sync();
      } finally {
        await directory.close();
      }
    } catch (error) {
      await rm(temporary, { force: true });
      throw error;
    }
  };
  const revoke = async (token: string) => {
    try {
      await config.issuer.revoke(token);
    } catch (error) {
      config.report(
        new T3AdapterError({ message: 'Unable to revoke a replaced T3 MCP session', cause: error })
      );
    }
  };
  const replace = async (previous: Session | null) => {
    // Repeated issuing failures must not turn every MCP call into another issue attempt.
    if (failedAt !== undefined && now() - failedAt < retryAfter)
      throw new McpCredentialUnavailable('T3 MCP session issuing is backing off');
    let issued: Session | undefined;
    try {
      issued = { ...(await config.issuer.issue(previous?.clientId)), issuedAt: now() };
      await mkdir(config.directory, { recursive: true, mode: 0o700 });
      await save(issued);
    } catch (error) {
      failedAt = now();
      failedByRuntime = error instanceof T3RuntimeUnavailable;
      if (issued) await revoke(issued.token);
      config.report(error);
      throw new McpCredentialUnavailable('Unable to provision a T3 MCP session');
    }
    failedAt = undefined;
    failedByRuntime = false;
    lastIssuedAt = now();
    if (previous) await revoke(previous.token);
    return issued;
  };
  // Renew a day ahead, or halfway through a shorter lifetime, so renewal cannot run per call.
  const fresh = (value: Session) => {
    const window = value.issuedAt
      ? Math.min(renewalWindow, (value.expiresAt - value.issuedAt) / 2)
      : renewalWindow;
    return value.expiresAt - now() > window;
  };
  const loadOnce = async (): Promise<Session | null> => {
    if (session !== undefined) return session;
    await mkdir(config.directory, { recursive: true, mode: 0o700 });
    await chmod(config.directory, 0o700);
    session = await load();
    if (session) await chmod(file, 0o600);
    return session;
  };
  // An unexpired session the endpoint has not just rejected, unless it was issued moments ago.
  const usableSession = (current: Session | null, rejected: string | undefined, recent: boolean) =>
    current && current.expiresAt > now() && (current.token !== rejected || recent) ? current : null;
  const obtain = async (rejected?: string) => {
    const current = await loadOnce();
    // A session issued moments ago that is rejected again is not reissued on every call.
    const recent = lastIssuedAt !== undefined && now() - lastIssuedAt < retryAfter;
    const usable = usableSession(current, rejected, recent);
    if (usable && (fresh(usable) || recent)) return usable;
    try {
      session = await replace(current);
      return session;
    } catch (error) {
      // A failed renewal keeps the unexpired session that the endpoint still accepts.
      if (usable) return usable;
      if (!failedByRuntime) tracker.observed(false);
      throw error;
    }
  };
  const shared = (rejected?: string) => {
    pending ??= obtain(rejected).finally(() => {
      pending = undefined;
    });
    return pending;
  };
  // Callers stop waiting on abort; issuing continues so a minted session is stored or revoked.
  const wait = async (operation: Promise<Session>, signal?: AbortSignal) => {
    // An abandoned operation still settles; its failure must not become an unhandled rejection.
    operation.catch(() => undefined);
    signal?.throwIfAborted();
    if (!signal) return operation;
    let abort: (() => void) | undefined;
    try {
      return await Promise.race([
        operation,
        new Promise<never>((_, reject) => {
          abort = () => reject(signal.reason);
          signal.addEventListener('abort', abort, { once: true });
        }),
      ]);
    } finally {
      if (abort) signal.removeEventListener('abort', abort);
    }
  };
  return {
    ...tracker,
    current: async (signal) => {
      signal?.throwIfAborted();
      const value = !pending && session && fresh(session) ? session : await wait(shared(), signal);
      return `Bearer ${value.token}`;
    },
    async rejected(header, signal) {
      const token = header.replace(/^Bearer /, '');
      // Settle an in-flight load first; it may already hold a replacement or the rejected token.
      const settle = async () => {
        const known = pending ? await pending.catch(() => undefined) : session;
        return known && known.token !== token ? known : shared(token);
      };
      const replacement = await wait(settle(), signal);
      return replacement.token === token ? undefined : `Bearer ${replacement.token}`;
    },
  };
}
