import { spawn, type ChildProcessByStdio } from 'node:child_process';
import { Readable, type Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { Effect } from 'effect';

class NativeWorkerError extends Error {
  readonly _tag = 'NativeWorkerError';
}

export interface NativeChild {
  readonly process: ChildProcessByStdio<Writable, Readable, null>;
  /** Exit code, or null after a signal. Rejects only when the process cannot start. */
  readonly exited: Promise<number | null>;
  readonly kill: () => void;
}
/** A running native process a shutdown can kill and wait for. */
export type ActiveNative = Pick<NativeChild, 'kill' | 'exited'>;
/** Resolves a worker module beside its caller in source, compiled and bundled layouts. */
export function nativeWorkerPath(name: string, base: string) {
  return fileURLToPath(new URL(base.endsWith('.ts') ? `./${name}.mts` : `./${name}.mjs`, base));
}
/** Spawns an isolated native worker as a scoped resource. Releasing the scope, including
 * by interruption, kills the worker and waits until it has exited and been reaped, so
 * an enclosing native slot is never returned while the process still runs. */
function nativeChild(path: string, argument: string, active?: Set<ActiveNative>) {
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
      const handle: NativeChild = { process: child, exited, kill: () => child.kill('SIGKILL') };
      active?.add(handle);
      return handle;
    }),
    (child) =>
      Effect.promise(async () => {
        child.kill();
        await child.exited.catch(() => undefined);
        active?.delete(child);
      })
  );
}

export interface RunNativeChildOptions<A, E> {
  readonly path: string;
  readonly argument: string;
  readonly input: AsyncIterable<Uint8Array>;
  readonly maxStdoutBytes: number;
  readonly parse: (stdout: Buffer) => A;
  readonly onError: (cause: unknown) => E;
  readonly active?: Set<ActiveNative>;
}

/** Runs one isolated native worker with bounded stdout, stdin streaming, abort killing,
 * and guaranteed child reaping on completion, error, interruption, or shutdown. */
export function runNativeChild<A, E>(options: RunNativeChildOptions<A, E>): Effect.Effect<A, E> {
  return Effect.scoped(
    Effect.gen(function* () {
      const child = yield* nativeChild(options.path, options.argument, options.active);
      return yield* Effect.tryPromise({
        try: async (signal) => {
          signal.addEventListener('abort', child.kill, { once: true });
          if (signal.aborted) child.kill();
          const output: Buffer[] = [];
          let size = 0;
          child.process.stdout.on('data', (chunk: Buffer) => {
            size += chunk.length;
            if (size > options.maxStdoutBytes) child.kill();
            else output.push(chunk);
          });
          // A child that exits stops its input, so slow storage cannot hold the slot after death.
          // 'close' waits for stdin, so only 'exit' can end it. Destroying a stalled input waits
          // for its source, so streaming is no longer awaited once the child has exited.
          const exited = new AbortController();
          const stopped = new Promise<void>((resolve) =>
            exited.signal.addEventListener('abort', () => resolve(), { once: true })
          );
          child.process.once('exit', () => exited.abort());
          if (child.process.exitCode !== null || child.process.signalCode !== null) exited.abort();
          try {
            const streamed = pipeline(Readable.from(options.input), child.process.stdin, {
              signal: exited.signal,
            }).catch((cause) => {
              if (exited.signal.aborted) return;
              child.kill();
              throw cause;
            });
            const [, code] = await Promise.all([Promise.race([streamed, stopped]), child.exited]);
            if (code !== 0 || signal.aborted || size > options.maxStdoutBytes)
              throw new NativeWorkerError('Native worker did not finish', {
                cause: { code, aborted: signal.aborted, oversize: size > options.maxStdoutBytes },
              });
            return options.parse(Buffer.concat(output));
          } finally {
            signal.removeEventListener('abort', child.kill);
          }
        },
        catch: options.onError,
      });
    })
  );
}
