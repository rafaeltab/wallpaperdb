import { createReadStream } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { Cause, Effect, Layer } from 'effect';
import { z } from 'zod';
import {
  RenditionProcessor,
  SourceBytes,
  SourceFailure,
  type RenditionProcessingResult,
} from '../../capabilities/sources/index.js';
import { NativeWork, nativeChild, nativeWorkerPath } from '../native/index.js';

const workerOutcomeSchema = z.union([
  z.object({ limitExceeded: z.literal(true) }).strict(),
  z
    .object({
      facts: z
        .object({
          width: z.number().int().positive(),
          height: z.number().int().positive(),
          format: z.enum(['jpg', 'png', 'webp']),
          mimeType: z.enum(['image/jpeg', 'image/png', 'image/webp']),
          byteLength: z.number().int().positive(),
          digest: z.string().regex(/^[a-f0-9]{64}$/),
          motion: z.literal('static'),
          range: z.enum(['sdr', 'hdr']).nullable(),
          gamut: z.enum(['srgb', 'p3', 'rec2020']).nullable(),
          depth: z
            .object({ kind: z.literal('single'), bits: z.number().int().min(1).max(32) })
            .strict()
            .nullable(),
          alpha: z.enum(['opaque', 'binary', 'fractional']).nullable(),
          orientation: z.number().int().min(1).max(8),
        })
        .strict(),
    })
    .strict(),
]);

const maxStdoutBytes = 4096;
const failure = (operation: string) => (cause: unknown) => new SourceFailure({ operation, cause });

interface Options {
  /** Complete per-request deadline spanning native slot wait, Source read and resize. */
  readonly timeoutMs: number;
  /** Optional parent directory for bounded transient staging files (defaults to os.tmpdir()). */
  readonly stagingDir?: string;
}

/** Runs one proportional SDR resize per isolated native child in the shared foreground lane.
 * Bounded transient files live inside a per-request directory removed on close, limit rejection,
 * cancellation, deadline expiry, or service shutdown. */
export function renditionProcessorLayer(options: Options) {
  return Layer.effect(
    RenditionProcessor,
    Effect.gen(function* () {
      const native = yield* NativeWork;
      const storage = yield* SourceBytes;
      const workerPath = nativeWorkerPath('rendition-worker', import.meta.url);
      const active = new Set<{ close: () => Promise<void> }>();

      yield* Effect.addFinalizer(() =>
        Effect.promise(async () => {
          const pending = [...active];
          await Promise.allSettled(pending.map((entry) => entry.close()));
        })
      );

      const executeChild = (input: AsyncIterable<Uint8Array>, argument: string) =>
        Effect.gen(function* () {
          const child = yield* nativeChild(workerPath, argument);
          return yield* Effect.tryPromise({
            try: async (signal) => {
              signal.addEventListener('abort', child.kill, { once: true });
              if (signal.aborted) child.kill();
              const output: Buffer[] = [];
              let size = 0;
              child.process.stdout.on('data', (chunk: Buffer) => {
                size += chunk.length;
                if (size > maxStdoutBytes) child.kill();
                else output.push(chunk);
              });
              try {
                const [, code] = await Promise.all([
                  pipeline(Readable.from(input), child.process.stdin).catch((cause) => {
                    child.kill();
                    throw cause;
                  }),
                  child.exited,
                ]);
                if (code !== 0 || signal.aborted || size > maxStdoutBytes)
                  throw new Error('Rendition processing did not finish', {
                    cause: { code, aborted: signal.aborted, oversize: size > maxStdoutBytes },
                  });
                return workerOutcomeSchema.parse(
                  JSON.parse(Buffer.concat(output).toString('utf8'))
                );
              } finally {
                signal.removeEventListener('abort', child.kill);
              }
            },
            catch: failure('resize-rendition'),
          });
        });

      const openStaged = (
        dir: string,
        outputPath: string,
        facts: Extract<z.infer<typeof workerOutcomeSchema>, { facts: unknown }>['facts']
      ): Extract<RenditionProcessingResult, { kind: 'processed' }> => {
        const stream = createReadStream(outputPath);
        stream.on('error', () => undefined);
        let cleaned: Promise<void> | undefined;
        let finishClosed!: () => void;
        const closed = new Promise<void>((resolve) => {
          finishClosed = resolve;
        });
        const handle = {
          close: () => {
            cleaned ??= (async () => {
              stream.destroy();
              await rm(dir, { recursive: true, force: true }).catch(() => undefined);
              active.delete(handle);
              finishClosed();
            })();
            return cleaned;
          },
        };
        active.add(handle);
        stream.once('close', () => {
          void handle.close();
        });
        return {
          kind: 'processed',
          facts,
          bytes: stream,
          close: () => Effect.promise(() => handle.close()),
          closed: Effect.promise(() => closed),
        };
      };

      return RenditionProcessor.of({
        resize: (job) =>
          native
            .run(
              'foreground',
              Effect.scoped(
                Effect.gen(function* () {
                  let handedOff = false;
                  const dir = yield* Effect.acquireRelease(
                    Effect.tryPromise({
                      try: () =>
                        mkdtemp(join(options.stagingDir ?? tmpdir(), 'wallpaperdb-rendition-')),
                      catch: failure('stage-rendition'),
                    }),
                    (path) =>
                      handedOff
                        ? Effect.void
                        : Effect.promise(() =>
                            rm(path, { recursive: true, force: true }).catch(() => undefined)
                          )
                  );
                  const inputPath = join(dir, 'input');
                  const outputPath = join(dir, 'output');
                  const opened = yield* Effect.acquireRelease(
                    storage.read(
                      job.sourceId,
                      job.assetId,
                      Math.min(options.timeoutMs, job.readLifetimeMs)
                    ),
                    (stream) => stream.close()
                  );
                  const outcome = yield* executeChild(
                    opened.bytes,
                    JSON.stringify({
                      format: job.format,
                      width: job.width,
                      height: job.height,
                      depthBits: job.depthBits,
                      sourceByteLength: job.sourceFacts.byteLength,
                      sourceDigest: job.sourceFacts.digest,
                      sourcePixels: job.sourceFacts.width * job.sourceFacts.height,
                      maxOutputBytes: job.maxOutputBytes,
                      inputPath,
                      outputPath,
                    })
                  );
                  if ('limitExceeded' in outcome)
                    return {
                      kind: 'output-limit-exceeded' as const,
                    } satisfies RenditionProcessingResult;
                  const staged = openStaged(dir, outputPath, outcome.facts);
                  handedOff = true;
                  return staged;
                })
              )
            )
            .pipe(
              Effect.timeoutOrElse({
                duration: options.timeoutMs,
                orElse: () =>
                  Effect.fail(failure('resize-rendition')(new Error('Deadline elapsed'))),
              }),
              Effect.tapError((error) =>
                error.operation === 'read-original'
                  ? Effect.void
                  : Effect.logWarning(
                      'Rendition processing failed',
                      { sourceId: job.sourceId, operation: error.operation },
                      Cause.fail(error)
                    )
              ),
              Effect.withSpan('asset.sources.resize-rendition')
            ),
      });
    })
  );
}
