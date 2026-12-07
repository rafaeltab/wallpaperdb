import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { chmod, mkdir, open, readFile, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import type { McpSessionIssuer } from './mcp-session.js';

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
});
type Session = z.infer<typeof stored>;
const renewalWindow = 86400000;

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
  retryAfterMs?: number;
}): McpAuthorization {
  const now = config.now ?? Date.now;
  const retryAfter = config.retryAfterMs ?? 60000;
  const tracker = healthTracker(now);
  const file = join(config.directory, 'session');
  const identity = { endpoint: config.endpoint, authBaseDir: config.authBaseDir ?? '' };
  let session: Session | null | undefined;
  let pending: Promise<Session> | undefined;
  let failedAt: number | undefined;
  let issuedAt: number | undefined;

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
    } catch {
      config.report(new Error('Unable to revoke a replaced T3 MCP session'));
    }
  };
  const replace = async (previous: Session | null) => {
    // Repeated issuing failures must not turn every MCP call into another issue attempt.
    if (failedAt !== undefined && now() - failedAt < retryAfter)
      throw new McpCredentialUnavailable('T3 MCP session issuing is backing off');
    let issued: Session | undefined;
    try {
      issued = await config.issuer.issue(previous?.clientId);
      await save(issued);
    } catch (error) {
      failedAt = now();
      if (issued) await revoke(issued.token);
      tracker.observed(false);
      config.report(error);
      throw new McpCredentialUnavailable('Unable to provision a T3 MCP session');
    }
    failedAt = undefined;
    issuedAt = now();
    if (previous) await revoke(previous.token);
    return issued;
  };
  const obtain = async (rejected?: string) => {
    await mkdir(config.directory, { recursive: true, mode: 0o700 });
    await chmod(config.directory, 0o700);
    if (session === undefined) session = await load();
    const valid = session && session.expiresAt - now() > renewalWindow;
    // A session issued moments ago that is rejected again is not reissued on every call.
    const recent = issuedAt !== undefined && now() - issuedAt < retryAfter;
    if (valid && session && (session.token !== rejected || recent)) {
      await chmod(file, 0o600);
      return session;
    }
    session = await replace(session);
    return session;
  };
  const shared = (rejected?: string) => {
    pending ??= obtain(rejected).finally(() => {
      pending = undefined;
    });
    return pending;
  };
  // Callers stop waiting on abort; issuing continues so a minted session is stored or revoked.
  const wait = async (operation: Promise<Session>, signal?: AbortSignal) => {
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
    current: async (signal) => `Bearer ${(await wait(shared(), signal)).token}`,
    async rejected(header, signal) {
      const token = header.replace(/^Bearer /, '');
      const replacement = await wait(
        pending ?? (session && session.token !== token ? Promise.resolve(session) : shared(token)),
        signal
      );
      return replacement.token === token ? undefined : `Bearer ${replacement.token}`;
    },
  };
}
