import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Cause, Effect, Layer } from 'effect';
import {
  maxHdrSourcePixels,
  PictureCrop,
  type PictureCropJob,
  type PictureCropResult,
  resolvePictureCrop,
  type SourceFacts,
  SourceFailure,
} from '../../capabilities/sources/index.js';
import { type ActiveNative, NativeWork, openHdrToolchain } from '../native/index.js';
import { hdrAvifScratchBytes, transformHdrAvif } from './hdr-avif.js';
import { hdrResizeFilterGraph } from './hdr-avif-filters.js';
import type { StagedByteBudget } from './storage-helpers.js';

interface Options {
  /** Complete deadline of one crop, spanning the native slot wait, staging and every tool. */
  readonly timeoutMs: number;
  readonly stagedBudget: StagedByteBudget;
  /** The pinned HDR toolchain bundle. Without the qualified build nothing is cropped. */
  readonly hdrToolchainDir?: string;
  readonly hdrThreads?: number;
  readonly stagingDir?: string;
}

const operation = 'crop-picture';
const failed = (cause: unknown) => new SourceFailure({ operation, cause });
const bounded = (bound: 'deadline' | 'shutdown' | 'capacity', cause: unknown) =>
  new SourceFailure({ operation, cause, bound });

const hdrModels: ReadonlySet<string> = new Set(['hdr-pq-avif', 'hdr-hlg-avif']);
const croppable = (facts: SourceFacts) =>
  hdrModels.has(facts.model) && facts.width * facts.height <= maxHdrSourcePixels;

/** Crops temporary HDR pictures with the pinned HDR tools in the shared native limiter. Each
 * crop owns a scratch directory counted against the staged-byte budget and removed when it
 * ends, by success, failure, cancellation, deadline or shutdown. */
export function pictureCropLayer(options: Options) {
  return Layer.effect(
    PictureCrop,
    Effect.gen(function* () {
      const native = yield* NativeWork;
      const toolchain = yield* Effect.promise(() => openHdrToolchain(options.hdrToolchainDir));
      const active = new Set<ActiveNative>();
      let disposed = false;
      yield* Effect.addFinalizer(() =>
        Effect.promise(async () => {
          disposed = true;
          const children = [...active];
          for (const child of children) child.kill();
          await Promise.allSettled(children.map((child) => child.exited));
        })
      );
      const supports = (facts: SourceFacts) => toolchain !== undefined && croppable(facts);

      const run = (
        job: PictureCropJob,
        pixels: NonNullable<ReturnType<typeof resolvePictureCrop>>
      ) =>
        Effect.scoped(
          Effect.gen(function* () {
            if (!toolchain) return { kind: 'unsupported-source-model' } as const;
            const output = { width: job.size, height: job.size };
            const release = options.stagedBudget.reserve(
              hdrAvifScratchBytes(job.facts, output) + job.maxOutputBytes
            );
            if (!release) return yield* bounded('capacity', 'staged-bytes-limit');
            yield* Effect.addFinalizer(() => Effect.sync(release));
            const dir = yield* Effect.acquireRelease(
              Effect.tryPromise({
                try: () => mkdtemp(join(options.stagingDir ?? tmpdir(), 'wallpaperdb-crop-')),
                catch: failed,
              }),
              (created) => Effect.promise(() => rm(created, { recursive: true, force: true }))
            );
            const result = yield* transformHdrAvif({
              operation,
              dir,
              input: job.bytes,
              expected: job.facts,
              maxOutputBytes: job.maxOutputBytes,
              toolchain,
              threads: options.hdrThreads ?? 1,
              active,
              accepts: (source) => job.facts.model === `hdr-${source.transfer}-avif`,
              graph: (source) =>
                hdrResizeFilterGraph({
                  transfer: source.transfer,
                  gamut: source.gamut,
                  alpha: source.info.alpha !== 'absent',
                  sourceWidth: pixels.size,
                  sourceHeight: pixels.size,
                  ...output,
                  framing: 'fill',
                  region: pixels,
                }),
            });
            if (result.limitExceeded) return { kind: 'output-limit-exceeded' } as const;
            const bytes = yield* Effect.tryPromise({
              try: () => readFile(result.output),
              catch: failed,
            });
            const { encoded } = result;
            return {
              kind: 'cropped',
              bytes,
              facts: {
                model: job.facts.model,
                mimeType: 'image/avif',
                width: encoded.orientedWidth,
                height: encoded.orientedHeight,
                hasAlpha: encoded.alpha !== 'absent',
                orientation: encoded.orientation,
                digest: result.digest,
                byteLength: result.byteLength,
              },
            } satisfies PictureCropResult;
          })
        );

      return PictureCrop.of({
        supports,
        crop: (job) =>
          Effect.suspend((): Effect.Effect<PictureCropResult, SourceFailure> => {
            if (!supports(job.facts)) return Effect.succeed({ kind: 'unsupported-source-model' });
            const pixels = resolvePictureCrop(job.facts, job.region);
            if (!pixels) return Effect.succeed({ kind: 'invalid-crop' });
            if (disposed) return Effect.fail(bounded('shutdown', 'shutting-down'));
            return native.run('foreground', run(job, pixels)).pipe(
              Effect.catchTag('NativeCapacityExceeded', (cause) =>
                Effect.fail(bounded('capacity', cause))
              ),
              Effect.timeoutOrElse({
                duration: options.timeoutMs,
                orElse: () => Effect.fail(bounded('deadline', 'timeout')),
              }),
              Effect.mapError((error) =>
                disposed && !error.bound ? bounded('shutdown', error.cause) : error
              ),
              Effect.tapError((error) =>
                Effect.logWarning(
                  'Picture crop failed',
                  { operation, bound: error.bound ?? 'unbounded', model: job.facts.model },
                  Cause.fail(error)
                )
              )
            );
          }).pipe(Effect.withSpan('asset.sources.crop-picture')),
      });
    })
  );
}
