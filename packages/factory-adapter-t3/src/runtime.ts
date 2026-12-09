import { constants } from 'node:fs';
import { access, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';

export type T3RuntimeFailure =
  | 'state-missing'
  | 'state-unreadable'
  | 'state-malformed'
  | 'binary-missing'
  | 'probe-failed'
  | 'incompatible';

export type T3RuntimeStatus =
  | { state: 'available'; binary: string }
  | { state: 'unavailable'; reason: T3RuntimeFailure; path: string };

const descriptions: Record<T3RuntimeFailure, string> = {
  'state-missing': 'T3 runtime state is missing',
  'state-unreadable': 'T3 runtime state is unreadable',
  'state-malformed': 'T3 runtime state has no valid active version',
  'binary-missing': 'T3 binary is missing or not executable',
  'probe-failed': 'T3 binary could not report its interface',
  incompatible: 'T3 installation lacks the required headless thread interface',
};

export class T3RuntimeUnavailable extends Error {
  constructor(
    readonly reason: T3RuntimeFailure,
    readonly path: string,
    options?: { cause?: unknown }
  ) {
    super(`${descriptions[reason]}: ${path}`, options);
    this.name = 'T3RuntimeUnavailable';
  }
}

// T3's launcher state is internal. Read only an exact version that cannot leave versions/.
const serviceState = z.object({
  activeVersion: z
    .string()
    .regex(/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/)
    .refine((version) => !version.includes('..')),
});

/** Waits for a shared operation without letting one caller's abort cancel it for others. */
function waitFor<A>(operation: Promise<A>, signal?: AbortSignal) {
  if (!signal) return operation;
  return new Promise<A>((resolve, reject) => {
    const abort = () => reject(signal.reason);
    if (signal.aborted) abort();
    else signal.addEventListener('abort', abort, { once: true });
    // Always observe the shared operation, so a failure after an abort is not unhandled.
    operation.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
  });
}

/** Resolves the T3 CLI on every invocation so T3 updates apply without a restart.
 * Each newly resolved binary must pass `compatible` once before Factory uses it.
 * A probe that cannot run is retried on the next invocation; it does not mark the
 * runtime incompatible. */
export function t3Runtime(config: {
  home: string;
  override?: string;
  compatible: (binary: string) => Promise<boolean>;
}) {
  const statePath = join(config.home, 'runtime', 'service-state.json');
  const versions = join(config.home, 'runtime', 'versions');
  const verifications = new Map<string, Promise<void>>();
  // The latest failed check of each binary, cleared when a check succeeds.
  const failures = new Map<string, 'incompatible' | 'probe-failed'>();

  const activeBinary = async () => {
    if (config.override) return config.override;
    let text: string;
    try {
      text = await readFile(statePath, 'utf8');
    } catch (cause) {
      const missing = z.object({ code: z.literal('ENOENT') }).safeParse(cause).success;
      throw new T3RuntimeUnavailable(missing ? 'state-missing' : 'state-unreadable', statePath, {
        cause,
      });
    }
    let version: string;
    try {
      version = serviceState.parse(JSON.parse(text)).activeVersion;
    } catch (cause) {
      throw new T3RuntimeUnavailable('state-malformed', statePath, { cause });
    }
    return join(versions, version, 't3');
  };
  const locate = async () => {
    const binary = await activeBinary();
    try {
      await access(binary, constants.X_OK);
    } catch (cause) {
      throw new T3RuntimeUnavailable('binary-missing', binary, { cause });
    }
    return binary;
  };
  const verify = (binary: string) => {
    let verification = verifications.get(binary);
    if (!verification) {
      verification = config.compatible(binary).then(
        (compatible) => {
          if (compatible) {
            failures.delete(binary);
            return;
          }
          verifications.delete(binary);
          failures.set(binary, 'incompatible');
          throw new T3RuntimeUnavailable('incompatible', binary);
        },
        (cause: unknown) => {
          verifications.delete(binary);
          failures.set(binary, 'probe-failed');
          throw new T3RuntimeUnavailable('probe-failed', binary, { cause });
        }
      );
      verifications.set(binary, verification);
    }
    return verification;
  };

  return {
    /** An override inside T3's versions directory stops following T3 updates. */
    pinsVersion: config.override?.startsWith(`${versions}/`) ?? false,
    binary: async (signal?: AbortSignal) => {
      const binary = await locate();
      await waitFor(verify(binary), signal);
      return binary;
    },
    /** Reads the current runtime without starting a process. A runtime that has not
     * been used yet is reported available until its first interface check fails. */
    status: async (): Promise<T3RuntimeStatus> => {
      try {
        const binary = await locate();
        const reason = failures.get(binary);
        return reason
          ? { state: 'unavailable', reason, path: binary }
          : { state: 'available', binary };
      } catch (error) {
        if (!(error instanceof T3RuntimeUnavailable)) throw error;
        return { state: 'unavailable', reason: error.reason, path: error.path };
      }
    },
  };
}
export type T3Runtime = ReturnType<typeof t3Runtime>;
