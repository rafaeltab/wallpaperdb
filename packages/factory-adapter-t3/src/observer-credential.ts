import { randomUUID } from 'node:crypto';
import { mkdir, readFile, open, rename, rm, chmod } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import { command, resolveExecutable, type Executable } from '@wallpaperdb/factory-platform';
import { T3AdapterError } from './errors.js';

/** Wait before reissuing through a new runtime after a failed attempt. */
const retryAfter = 60000;
const session = z.object({
  sessionId: z.string().min(1),
  token: z.string().min(1),
  method: z.literal('bearer-access-token'),
  scopes: z.tuple([z.literal('orchestration:read')]),
  expiresAt: z.string().datetime(),
});
/** Host-side provisioning stays separate from the existing MCP-only credential.
 * A session records the binary that issued it; a T3 runtime change reissues it. */
export function t3ObserverCredential(config: {
  binary: Executable;
  project: string;
  directory: string;
  origin: string;
  authBaseDir?: string;
  now?: () => number;
  report: (error: unknown) => void;
}) {
  const now = config.now ?? Date.now;
  let pending: Promise<{ token: string; expiresAt: number; replaced: AbortSignal }> | undefined;
  let reissueFailed: { binary: string; at: number } | undefined;
  let activeToken: string | undefined;
  let replacement = new AbortController();
  const file = join(config.directory, 'session');
  const location = config.authBaseDir ? ['--base-dir', config.authBaseDir] : [];
  const revoke = async (binary: string, id: string, signal?: AbortSignal) => {
    try {
      await command(binary, ['auth', 'session', 'revoke', id, ...location], config.project, signal);
    } catch {
      config.report(
        new T3AdapterError({ message: 'Unable to revoke replaced T3 observer session' })
      );
    }
  };
  const load = async () => {
    try {
      return session
        .extend({
          binary: z.string(),
          origin: z.literal(config.origin),
          authBaseDir: z.literal(config.authBaseDir ?? ''),
        })
        .parse(JSON.parse(await readFile(file, 'utf8')));
    } catch {
      return null;
    }
  };
  // A stored session with more than a day left is reused instead of reissued.
  const longLived = <T extends { expiresAt: string }>(stored: T | null) =>
    stored && Date.parse(stored.expiresAt) - now() > 86400000 ? stored : undefined;
  const backingOff = (binary: string) =>
    reissueFailed?.binary === binary && now() - reissueFailed.at < retryAfter;
  const obtain = async (replace: boolean, signal?: AbortSignal) => {
    await mkdir(config.directory, { recursive: true, mode: 0o700 });
    await chmod(config.directory, 0o700);
    const previous = await load();
    const reusable = replace ? undefined : longLived(previous);
    const reuse = async (stored: NonNullable<typeof reusable>) => {
      await chmod(file, 0o600);
      return { token: stored.token, expiresAt: Date.parse(stored.expiresAt) };
    };
    let binary: string;
    try {
      binary = await resolveExecutable(config.binary, signal);
    } catch (error) {
      // A stored session needs no CLI. Keep observing while T3 restores its runtime.
      if (reusable) return reuse(reusable);
      throw error;
    }
    if (reusable?.binary === binary) return reuse(reusable);
    // After a runtime change, a failed reissue keeps the valid session and waits before
    // trying the new binary again instead of issuing on every observer call.
    if (reusable && backingOff(binary)) return reuse(reusable);
    let issued: z.infer<typeof session>;
    try {
      issued = session.parse(
        JSON.parse(
          await command(
            binary,
            [
              'auth',
              'session',
              'issue',
              ...location,
              '--scope',
              'orchestration:read',
              '--ttl',
              '30d',
              '--label',
              'WallpaperDB factory read-only observer',
              '--json',
            ],
            config.project,
            signal
          )
        )
      );
    } catch {
      // Child-process output and malformed credential JSON must never enter telemetry.
      const failure = new T3AdapterError({
        message: 'Unable to provision a read-only T3 observer session',
      });
      if (!reusable) throw failure;
      reissueFailed = { binary, at: now() };
      config.report(failure);
      return reuse(reusable);
    }
    reissueFailed = undefined;
    await persist(issued, binary, signal);
    if (previous) await revoke(binary, previous.sessionId, signal);
    return { token: issued.token, expiresAt: Date.parse(issued.expiresAt) };
  };
  /** Store a new session atomically, revoking it if it cannot be kept. */
  const persist = async (issued: z.infer<typeof session>, binary: string, signal?: AbortSignal) => {
    const temporary = join(config.directory, `.session-${randomUUID()}`);
    try {
      const descriptor = await open(temporary, 'wx', 0o600);
      try {
        await descriptor.writeFile(
          JSON.stringify({
            ...issued,
            binary,
            origin: config.origin,
            authBaseDir: config.authBaseDir ?? '',
          })
        );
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
      await revoke(binary, issued.sessionId, signal);
      throw error;
    }
  };
  return (replace = false, signal?: AbortSignal) => {
    pending ??= obtain(replace, signal)
      .then((value) => {
        if (activeToken !== value.token) {
          replacement.abort();
          replacement = new AbortController();
          activeToken = value.token;
        }
        return { ...value, replaced: replacement.signal };
      })
      .finally(() => {
        pending = undefined;
      });
    return pending;
  };
}
