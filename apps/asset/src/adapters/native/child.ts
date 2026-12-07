import { spawn, type ChildProcessByStdio } from 'node:child_process';
import type { Readable, Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { Effect } from 'effect';

export interface NativeChild {
  readonly process: ChildProcessByStdio<Writable, Readable, null>;
  /** Exit code, or null after a signal. Rejects only when the process cannot start. */
  readonly exited: Promise<number | null>;
  readonly kill: () => void;
}
/** Resolves a worker module beside its caller in source, compiled and bundled layouts. */
export function nativeWorkerPath(name: string, base: string) {
  return fileURLToPath(new URL(base.endsWith('.ts') ? `./${name}.mts` : `./${name}.mjs`, base));
}
/** Spawns an isolated native worker as a scoped resource. Releasing the scope, including
 * by interruption, kills the worker and waits until it has exited and been reaped, so
 * an enclosing native slot is never returned while the process still runs. */
export function nativeChild(path: string, argument: string) {
  return Effect.acquireRelease(
    Effect.sync((): NativeChild => {
      const child = spawn(
        process.execPath,
        [...(path.endsWith('.mts') ? ['--import', 'tsx'] : []), path, argument],
        // Diagnostics never include arbitrary input bytes.
        { stdio: ['pipe', 'pipe', 'ignore'] }
      );
      const exited = new Promise<number | null>((resolve, reject) => {
        child.once('error', reject);
        child.once('close', resolve);
      });
      exited.catch(() => undefined);
      return { process: child, exited, kill: () => child.kill('SIGKILL') };
    }),
    (child) =>
      Effect.promise(async () => {
        child.kill();
        await child.exited.catch(() => undefined);
      })
  );
}
