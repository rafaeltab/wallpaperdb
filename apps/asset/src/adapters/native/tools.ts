import { spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Effect } from 'effect';
import type { ActiveNative } from './child.js';

interface NativeToolExit {
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly aborted: boolean;
  readonly oversize: boolean;
  readonly diagnostics: string;
}

/** A tool that ran and did not finish cleanly. A spawn failure is not one of these. */
export class NativeToolError extends Error {
  readonly _tag = 'NativeToolError';
  constructor(readonly exit: NativeToolExit) {
    super('Native tool did not finish');
  }
}

/** The pinned build the HDR paths were qualified with, and the digest of what it was built
 * from: its sources, patches, build script and the packages that decide the generated code.
 * A bundle that records another revision or other inputs is a different build, so its paths
 * stay unqualified. */
const hdrToolchainRevision = 'hdr-toolchain-3';
const hdrToolchainInputs = '568ebbad44774aab1f7241c8968f3ba8dc051137b41357654fbebdbe9c8919d0';

export interface HdrToolchain {
  readonly revision: typeof hdrToolchainRevision;
  readonly avifdec: string;
  readonly avifenc: string;
  readonly ffmpeg: string;
}

/** Opens the toolchain bundle in a directory, or nothing when it is absent or another build. */
export async function openHdrToolchain(
  directory: string | undefined
): Promise<HdrToolchain | undefined> {
  if (!directory) return undefined;
  const recorded = (name: string) =>
    readFile(join(directory, name), 'utf8').then(
      (text) => text.trim(),
      () => undefined
    );
  if ((await recorded('revision')) !== hdrToolchainRevision) return undefined;
  if ((await recorded('inputs.sha256')) !== hdrToolchainInputs) return undefined;
  const tool = (name: string) => join(directory, 'bin', name);
  return {
    revision: hdrToolchainRevision,
    avifdec: tool('avifdec'),
    avifenc: tool('avifenc'),
    ffmpeg: tool('ffmpeg'),
  };
}

const maxDiagnosticBytes = 2048;

interface NativeToolOptions<E> {
  readonly path: string;
  readonly args: readonly string[];
  /** Receives stdout as it arrives. Without it, stdout is collected up to `maxStdoutBytes`. */
  readonly onStdout?: (chunk: Buffer) => void;
  readonly maxStdoutBytes?: number;
  /** FFmpeg can conceal damaged input and exit zero; at its error log level any diagnostic
   * disqualifies the output. */
  readonly failOnDiagnostics?: boolean;
  readonly onError: (cause: unknown) => E;
  readonly active?: Set<ActiveNative>;
}

/** Runs one pinned native tool as a direct child without a shell or inherited environment.
 * Releasing the scope, including by interruption, kills the tool and waits until it has exited
 * and been reaped, so an enclosing native slot is never returned while it still runs. */
export function runNativeTool<E>(options: NativeToolOptions<E>): Effect.Effect<Buffer, E> {
  const maxStdoutBytes = options.maxStdoutBytes ?? 0;
  return Effect.scoped(
    Effect.gen(function* () {
      const child = yield* Effect.acquireRelease(
        Effect.sync(() => {
          const spawned = spawn(options.path, [...options.args], {
            stdio: ['ignore', 'pipe', 'pipe'],
            env: {},
          });
          let signalled: NodeJS.Signals | null = null;
          const exited = new Promise<number | null>((resolve, reject) => {
            spawned.once('error', reject);
            spawned.once('close', (code, signal) => {
              signalled = signal;
              resolve(code);
            });
          });
          exited.catch(() => undefined);
          const handle = {
            process: spawned,
            exited,
            signal: () => signalled,
            kill: () => spawned.kill('SIGKILL'),
          };
          options.active?.add(handle);
          return handle;
        }),
        (handle) =>
          Effect.promise(async () => {
            handle.kill();
            await handle.exited.catch(() => undefined);
            options.active?.delete(handle);
          })
      );
      return yield* Effect.tryPromise({
        try: async (signal) => {
          signal.addEventListener('abort', child.kill, { once: true });
          if (signal.aborted) child.kill();
          const output: Buffer[] = [];
          let size = 0;
          let diagnostics = Buffer.alloc(0);
          child.process.stdout.on('data', (chunk: Buffer) => {
            if (options.onStdout) return options.onStdout(chunk);
            size += chunk.length;
            if (size > maxStdoutBytes) child.kill();
            else output.push(chunk);
          });
          child.process.stderr.on('data', (chunk: Buffer) => {
            diagnostics = Buffer.concat([diagnostics, chunk]).subarray(-maxDiagnosticBytes);
          });
          try {
            const code = await child.exited;
            const failed =
              code !== 0 ||
              signal.aborted ||
              size > maxStdoutBytes ||
              (options.failOnDiagnostics === true && diagnostics.length > 0);
            if (failed)
              throw new NativeToolError({
                code,
                signal: child.signal(),
                aborted: signal.aborted,
                oversize: size > maxStdoutBytes,
                diagnostics: diagnostics.toString('utf8'),
              });
            return Buffer.concat(output);
          } finally {
            signal.removeEventListener('abort', child.kill);
          }
        },
        catch: options.onError,
      });
    })
  );
}
