import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Cause, Effect, Layer } from 'effect';
import {
  animationWithinLimits,
  type ConfiguredAnimationLimits,
  maxHdrSourcePixels,
  PictureCrop,
  type PictureCropJob,
  type PictureCropResult,
  type RenditionLimits,
  resolveHdrCropAnimationLimits,
  resolvePictureCrop,
  type SourceFacts,
  SourceFailure,
} from '../../capabilities/sources/index.js';
import {
  type ActiveNative,
  type HdrAvifEncoding,
  NativeWork,
  openHdrToolchain,
} from '../native/index.js';
import { hdrAvifScratchBytes, transformHdrAvif } from './hdr-avif.js';
import { transformAnimatedHdrAvif } from './hdr-avif-animation.js';
import { hdrResizeFilterGraph } from './hdr-avif-filters.js';
import type { StagedByteBudget } from './storage-helpers.js';

type AnimationLimits = Pick<RenditionLimits, 'maxAnimationFrames' | 'maxAnimationPixels'>;

interface Options {
  /** Complete deadline of one crop, spanning the native slot wait, staging and every tool. */
  readonly timeoutMs: number;
  readonly stagedBudget: StagedByteBudget;
  /** The pinned HDR toolchain bundle. Without the qualified build nothing is cropped. */
  readonly hdrToolchainDir?: string;
  readonly hdrThreads?: number;
  readonly stagingDir?: string;
  readonly animationLimits?: ConfiguredAnimationLimits;
}

const operation = 'crop-picture';
const failed = (cause: unknown) => new SourceFailure({ operation, cause });
const bounded = (bound: 'deadline' | 'shutdown' | 'capacity', cause: unknown) =>
  new SourceFailure({ operation, cause, bound });

/** Reserves for one crop, and tells whether it alone needed more than the whole budget. */
function ownReservations(budget: StagedByteBudget) {
  let held = 0;
  let exceeded = false;
  return {
    exceeded: () => exceeded,
    reserve: (bytes: number) => {
      const release = budget.reserve(bytes);
      if (!release) {
        exceeded ||= held + bytes > budget.maxBytes;
        return null;
      }
      held += bytes;
      let released = false;
      return () => {
        if (released) return;
        released = true;
        held -= bytes;
        release();
      };
    },
  };
}

/** Passes a picture through, and tells whether all of it arrived. */
function arrivals(bytes: AsyncIterable<Uint8Array>) {
  let complete = false;
  return {
    complete: () => complete,
    bytes: (async function* () {
      yield* bytes;
      complete = true;
    })(),
  };
}

const staticHdrModels: ReadonlySet<string> = new Set(['hdr-pq-avif', 'hdr-hlg-avif']);

const croppable = (facts: SourceFacts, limits: AnimationLimits) => {
  if (facts.width * facts.height > maxHdrSourcePixels) return false;
  if (staticHdrModels.has(facts.model)) return !facts.animation;
  return (
    facts.model === 'animated-hdr-pq-avif' &&
    facts.animation !== undefined &&
    facts.animation.frames >= 2 &&
    animationWithinLimits(facts, limits)
  );
};

const cropGraph =
  (
    pixels: NonNullable<ReturnType<typeof resolvePictureCrop>>,
    output: { readonly width: number; readonly height: number }
  ) =>
  (source: HdrAvifEncoding) =>
    hdrResizeFilterGraph({
      transfer: source.transfer,
      gamut: source.gamut,
      alpha: source.info.alpha !== 'absent',
      sourceWidth: pixels.size,
      sourceHeight: pixels.size,
      ...output,
      framing: 'fill',
      region: pixels,
    });

/** Crops temporary HDR pictures with the pinned HDR tools in the shared native limiter. Each
 * crop owns a scratch directory counted against the staged-byte budget and removed when it
 * ends, by success, failure, cancellation, deadline or shutdown. */
export function pictureCropLayer(options: Options) {
  const animationLimits = resolveHdrCropAnimationLimits(options.animationLimits);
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
      const supports = (facts: SourceFacts) =>
        toolchain !== undefined && croppable(facts, animationLimits);

      const run = (
        job: PictureCropJob,
        pixels: NonNullable<ReturnType<typeof resolvePictureCrop>>,
        scratch: ReturnType<typeof ownReservations>
      ) =>
        Effect.scoped(
          Effect.gen(function* () {
            if (!toolchain) return { kind: 'unsupported-source-model' } as const;
            const output = { width: job.size, height: job.size };
            const release = scratch.reserve(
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
            const common = {
              operation,
              dir,
              input: job.bytes,
              expected: job.facts,
              maxOutputBytes: job.maxOutputBytes,
              toolchain,
              threads: options.hdrThreads ?? 1,
              active,
              graph: cropGraph(pixels, output),
            };
            if (job.facts.model === 'animated-hdr-pq-avif') {
              const maxOutputFrames = Math.min(
                animationLimits.maxAnimationFrames,
                Math.floor(animationLimits.maxAnimationPixels / (job.size * job.size))
              );
              if (maxOutputFrames < 2) return { kind: 'output-limit-exceeded' } as const;
              const result = yield* transformAnimatedHdrAvif({
                ...common,
                ...output,
                accepts: (source) => source.transfer === 'pq',
                sizeFit: true,
                maxOutputFrames,
                reserveExtra: scratch.reserve,
              });
              if ('limitExceeded' in result) return { kind: 'output-limit-exceeded' } as const;
              const bytes = yield* Effect.tryPromise({
                try: () => readFile(result.output),
                catch: failed,
              });
              const { encoded, animation } = result;
              return {
                kind: 'cropped',
                bytes,
                facts: {
                  model: 'animated-hdr-pq-avif',
                  mimeType: 'image/avif',
                  width: encoded.orientedWidth,
                  height: encoded.orientedHeight,
                  hasAlpha: encoded.alpha !== 'absent',
                  orientation: encoded.orientation,
                  animation: {
                    frames: encoded.frames,
                    loop: animation.loop,
                    delaysMs: animation.delaysMs,
                  },
                  digest: result.digest,
                  byteLength: result.byteLength,
                },
              } satisfies PictureCropResult;
            }
            const result = yield* transformHdrAvif({
              ...common,
              accepts: (source) => job.facts.model === `hdr-${source.transfer}-avif`,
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
            const scratch = ownReservations(options.stagedBudget);
            const input = arrivals(job.bytes);
            const work = run({ ...job, bytes: input.bytes }, pixels, scratch).pipe(
              Effect.catchTag('SourceFailure', (failure) =>
                failure.bound === 'capacity' && scratch.exceeded()
                  ? Effect.succeed({ kind: 'processing-limit-exceeded' } as const)
                  : Effect.fail(failure)
              )
            );
            return native.run('foreground', work).pipe(
              Effect.catchTag('NativeCapacityExceeded', (cause) =>
                Effect.fail(bounded('capacity', cause))
              ),
              Effect.timeoutOrElse({
                duration: options.timeoutMs,
                // Until all of the picture arrived, the wait was for a slot or for storage.
                orElse: () =>
                  Effect.fail(bounded(input.complete() ? 'deadline' : 'capacity', 'timeout')),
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
