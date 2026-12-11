import { createReadStream, type ReadStream } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Cause, Clock, Effect, Exit, Layer } from 'effect';
import { z } from 'zod';
import {
  defaultRenditionQualification,
  qualifiedJobDepthBits,
  MaterializedBytes,
  RenditionProcessor,
  SourceBytes,
  SourceFailure,
  type RenditionProcessingJob,
  type RenditionProcessingResult,
} from '../../capabilities/sources/index.js';
import { NativeWork, nativeWorkerPath, runNativeChild, type NativeChild } from '../native/index.js';

const workerOutcomeSchema = z.union([
  z.object({ limitExceeded: z.literal(true) }).strict(),
  z
    .object({
      facts: z
        .object({
          width: z.number().int().positive(),
          height: z.number().int().positive(),
          format: z.enum(['jpg', 'png', 'webp', 'avif', 'gif']),
          mimeType: z.enum(['image/jpeg', 'image/png', 'image/webp', 'image/avif', 'image/gif']),
          byteLength: z.number().int().positive(),
          digest: z.string().regex(/^[a-f0-9]{64}$/),
          motion: z.enum(['static', 'animated']),
          range: z.enum(['sdr', 'hdr']).nullable(),
          gamut: z.enum(['srgb', 'p3', 'rec2020']).nullable(),
          depth: z
            .object({ kind: z.literal('single'), bits: z.number().int().min(1).max(32) })
            .strict()
            .nullable(),
          alpha: z.enum(['opaque', 'binary', 'fractional']).nullable(),
          orientation: z.number().int().min(1).max(8),
          animation: z
            .object({
              frames: z.number().int().min(2),
              loop: z.number().int().min(0).max(65535),
              delaysMs: z.array(z.number().int().min(0).max(16777215)),
            })
            .strict()
            .optional(),
        })
        .strict(),
    })
    .strict(),
]);

type ProcessedFacts = Extract<z.infer<typeof workerOutcomeSchema>, { facts: unknown }>['facts'];
/** Output facts take at most 4 KiB plus nine bytes per frame delay: eight digits of a 24-bit
 * millisecond value and a separator. An output never has more frames than its Source. */
const maxStdoutBytes = (job: RenditionProcessingJob) =>
  4096 + 9 * (job.sourceFacts.animation?.frames ?? 1);
const failure = (operation: string) => (cause: unknown) => new SourceFailure({ operation, cause });

interface Options {
  /** Complete per-request deadline spanning native slot wait, Source read and resize. */
  readonly timeoutMs: number;
  /** Optional parent directory for bounded transient staging files (defaults to os.tmpdir()). */
  readonly stagingDir?: string;
}

const sourceFormats: Readonly<Record<string, 'jpg' | 'png' | 'webp'>> = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
};

/** The bytes the worker decodes: a stored input in place of its Source when the job names one. */
function decodedInput(job: RenditionProcessingJob) {
  const facts = job.input?.facts ?? job.sourceFacts;
  return {
    sourceFormat: sourceFormats[facts.mimeType],
    sourceFrames: facts.animation?.frames ?? 1,
    sourceByteLength: facts.byteLength,
    sourceDigest: facts.digest,
    sourcePixels: facts.width * facts.height,
  };
}

function workerArgument(job: RenditionProcessingJob, depthBits: 8 | 16, dir: string) {
  return JSON.stringify({
    ...decodedInput(job),
    format: job.format,
    width: job.width,
    height: job.height,
    framing: job.framing,
    contentWidth: job.contentWidth,
    contentHeight: job.contentHeight,
    ...(job.padding !== undefined ? { padding: job.padding } : {}),
    gamut: job.gamut,
    gamutOperation: job.gamutOperation,
    alphaOperation: job.alphaOperation,
    depthBits,
    motion: job.motion,
    maxOutputBytes: job.maxOutputBytes,
    inputPath: join(dir, 'input'),
    stagePath: join(dir, 'stage'),
    // libvips chooses its uncompressed native format from the extension.
    framesPath: join(dir, 'frames.v'),
    outputPath: join(dir, 'output'),
  });
}

function openStagedRendition(
  outputPath: string,
  facts: ProcessedFacts,
  removeDir: () => Promise<void>,
  activeStaged: Set<{ close: () => Promise<void> }>
): Extract<RenditionProcessingResult, { kind: 'processed' }> {
  let stream: ReadStream | undefined;
  let closedFlag = false;
  let cleaned: Promise<void> | undefined;
  let finishClosed!: () => void;
  const closed = new Promise<void>((resolve) => {
    finishClosed = resolve;
  });
  const handle = {
    close: () => {
      cleaned ??= (async () => {
        closedFlag = true;
        stream?.destroy();
        await removeDir();
        activeStaged.delete(handle);
        finishClosed();
      })();
      return cleaned;
    },
  };
  activeStaged.add(handle);
  const bytes: AsyncIterable<Uint8Array> = {
    async *[Symbol.asyncIterator]() {
      if (closedFlag) return;
      stream = createReadStream(outputPath);
      try {
        for await (const chunk of stream) yield chunk as Buffer;
      } finally {
        await handle.close();
      }
    },
  };
  return {
    kind: 'processed',
    facts,
    bytes,
    close: () => Effect.promise(() => handle.close()),
    closed: Effect.promise(() => closed),
  };
}

/** Runs one SDR resize or conversion per isolated native child in the shared foreground lane.
 * Bounded transient files live inside a per-request directory removed on close, limit rejection,
 * cancellation, deadline expiry, or service shutdown. */
export function renditionProcessorLayer(options: Options) {
  return Layer.effect(
    RenditionProcessor,
    Effect.gen(function* () {
      const native = yield* NativeWork;
      const storage = yield* SourceBytes;
      const materialized = yield* MaterializedBytes;
      const openInput = (job: RenditionProcessingJob, lifetimeMs: number) =>
        job.input
          ? materialized.read(job.assetId, job.input, lifetimeMs)
          : storage.read(job.sourceId, job.assetId, lifetimeMs);
      const workerPath = nativeWorkerPath('rendition-worker', import.meta.url);
      const activeChildren = new Set<NativeChild>();
      const activeStaged = new Set<{ close: () => Promise<void> }>();
      const stagedDirs = new Set<string>();
      let disposed = false;

      const removeDir = async (dir: string) => {
        await rm(dir, { recursive: true, force: true }).catch(() => undefined);
        stagedDirs.delete(dir);
      };

      yield* Effect.addFinalizer(() =>
        Effect.promise(async () => {
          disposed = true;
          const children = [...activeChildren];
          for (const child of children) child.kill();
          await Promise.allSettled(children.map((child) => child.exited));
          await Promise.allSettled([...activeStaged].map((entry) => entry.close()));
          await Promise.allSettled([...stagedDirs].map((dir) => removeDir(dir)));
        })
      );

      const runInSlot = (job: RenditionProcessingJob, depthBits: 8 | 16, dir: string) =>
        Effect.scoped(
          Effect.gen(function* () {
            if (disposed)
              return yield* new SourceFailure({
                operation: 'resize-rendition',
                cause: 'shutting-down',
                bound: 'shutdown',
              });
            const remainingReadMs = job.readExpiresAt - (yield* Clock.currentTimeMillis);
            if (remainingReadMs <= 0)
              return yield* new SourceFailure({
                operation: 'deliver',
                cause: 'read-expired',
                bound: 'deadline',
              });
            const opened = yield* Effect.acquireRelease(
              openInput(job, Math.min(options.timeoutMs, remainingReadMs)),
              (stream) => stream.close()
            );
            if (disposed)
              return yield* new SourceFailure({
                operation: 'resize-rendition',
                cause: 'shutting-down',
                bound: 'shutdown',
              });
            return yield* runNativeChild({
              path: workerPath,
              argument: workerArgument(job, depthBits, dir),
              input: opened.bytes,
              maxStdoutBytes: maxStdoutBytes(job),
              parse: (stdout) => workerOutcomeSchema.parse(JSON.parse(stdout.toString('utf8'))),
              onError: failure('resize-rendition'),
              active: activeChildren,
            });
          })
        );

      const executeBounded = (job: RenditionProcessingJob, depthBits: 8 | 16, dir: string) =>
        native.run('foreground', runInSlot(job, depthBits, dir)).pipe(
          Effect.timeoutOrElse({
            duration: options.timeoutMs,
            orElse: () =>
              Effect.fail(
                new SourceFailure({
                  operation: 'resize-rendition',
                  cause: 'timeout',
                  bound: 'deadline',
                })
              ),
          })
        );

      return RenditionProcessor.of({
        qualification: defaultRenditionQualification,
        process: (job) =>
          Effect.uninterruptibleMask((restore) =>
            Effect.gen(function* () {
              const depthBits = qualifiedJobDepthBits(job);
              if (!depthBits)
                return yield* new SourceFailure({
                  operation: 'unsupported-path',
                  cause: job.path,
                });
              if (disposed)
                return yield* new SourceFailure({
                  operation: 'resize-rendition',
                  cause: 'shutting-down',
                  bound: 'shutdown',
                });
              const dir = yield* Effect.tryPromise({
                try: () => mkdtemp(join(options.stagingDir ?? tmpdir(), 'wallpaperdb-rendition-')),
                catch: failure('stage-rendition'),
              });
              stagedDirs.add(dir);
              const cleanupDir = Effect.promise(() => removeDir(dir));
              if (disposed) {
                yield* cleanupDir;
                return yield* new SourceFailure({
                  operation: 'resize-rendition',
                  cause: 'shutting-down',
                  bound: 'shutdown',
                });
              }
              const outcome = yield* restore(executeBounded(job, depthBits, dir)).pipe(
                Effect.onExit((exit) => (Exit.isFailure(exit) ? cleanupDir : Effect.void))
              );
              if ('limitExceeded' in outcome) {
                yield* cleanupDir;
                return {
                  kind: 'output-limit-exceeded' as const,
                } satisfies RenditionProcessingResult;
              }
              if (disposed) {
                yield* cleanupDir;
                return yield* new SourceFailure({
                  operation: 'resize-rendition',
                  cause: 'shutting-down',
                  bound: 'shutdown',
                });
              }
              return openStagedRendition(
                join(dir, 'output'),
                outcome.facts,
                () => removeDir(dir),
                activeStaged
              );
            })
          ).pipe(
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
