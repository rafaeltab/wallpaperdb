import { Cause, Context, Data, Effect, Layer } from 'effect';
import { z } from 'zod';
import {
  InspectionFailure,
  type InspectionOutcome,
  SupplementaryInspector,
} from '../../capabilities/inspection/index.js';
import { type RenditionLimits, SourceBytes } from '../../capabilities/sources/index.js';
import { NativeWork, nativeWorkerPath, openHdrToolchain, runNativeChild } from '../native/index.js';
import { inspectHdrAvifSource } from './hdr-avif.js';

const outcomeSchema = z.union([
  z.object({ uninspectable: z.literal(true) }).strict(),
  z
    .object({
      facts: z
        .object({
          range: z.enum(['sdr', 'hdr']).nullable(),
          gamut: z.enum(['srgb', 'p3', 'rec2020']).nullable(),
          depth: z
            .union([
              z
                .object({ kind: z.literal('single'), bits: z.number().int().min(1).max(32) })
                .strict(),
              z
                .object({
                  kind: z.literal('gain-map'),
                  baseBits: z.literal(8),
                  mapBits: z.literal(8),
                })
                .strict(),
            ])
            .nullable(),
          alpha: z.enum(['opaque', 'binary', 'fractional']),
        })
        .strict(),
    })
    .strict(),
]);
const formats: Readonly<Record<string, 'jpg' | 'png' | 'webp'>> = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
};
const maxOutputBytes = 4096;
class SupplementaryInspectionError extends Data.TaggedError('SupplementaryInspectionError')<{
  readonly message: string;
  readonly cause?: unknown;
}> {}
interface Options {
  /** Complete per-file deadline, including reading the immutable bytes. */
  readonly timeoutMs: number;
  /** The pinned HDR toolchain bundle. Without the qualified build, AVIF stays uninspectable. */
  readonly hdrToolchainDir?: string;
  /** Scratch bytes of HDR inspection count against this shared budget. */
  readonly stagedBudget?: { readonly reserve: (bytes: number) => (() => void) | null };
  readonly stagingDir?: string;
  readonly animationLimits?: Pick<RenditionLimits, 'maxAnimationFrames' | 'maxAnimationPixels'>;
}
/** Whether the current fiber already holds this inspector's background slot. */
const Reserved = Context.Reference<boolean>('wallpaperdb.asset.inspection.NativeSlotReserved', {
  defaultValue: () => false,
});
const failure = (operation: string) => (cause: unknown) =>
  new InspectionFailure({ operation, cause });

/** Runs one Source per isolated child in the background native lane. Interruption,
 * deadline expiry and shutdown kill the child and wait for it to exit before the
 * native slot is released. Shutdown interrupts in-flight work through the runtime. */
export function supplementaryInspectorLayer(options: Options) {
  return Layer.effect(
    SupplementaryInspector,
    Effect.gen(function* () {
      const native = yield* NativeWork;
      const storage = yield* SourceBytes;
      const path = nativeWorkerPath('supplementary-worker', import.meta.url);
      const hdrToolchain = yield* Effect.promise(() => openHdrToolchain(options.hdrToolchainDir));
      const execute = (input: AsyncIterable<Uint8Array>, argument: string) =>
        runNativeChild({
          path,
          argument,
          input,
          maxStdoutBytes: maxOutputBytes,
          parse: (stdout) => outcomeSchema.parse(JSON.parse(stdout.toString('utf8'))),
          onError: failure('inspect-supplementary'),
        });
      const reserve = <A, E, R>(work: Effect.Effect<A, E, R>) =>
        native.run('background', Effect.provideService(work, Reserved, true)).pipe(
          Effect.catchTag('NativeCapacityExceeded', (cause) => {
            const error = failure('inspect-supplementary')(cause);
            return Effect.logWarning(
              'Supplementary inspection admission failed',
              { operation: error.operation },
              Cause.fail(error)
            ).pipe(Effect.andThen(Effect.fail(error)));
          })
        );
      return SupplementaryInspector.of({
        reserve,
        inspect: (work) =>
          Effect.gen(function* () {
            const reserved = yield* Reserved;
            const inspection = Effect.gen(function* () {
              const format = formats[work.facts.mimeType];
              const hdr = work.facts.mimeType === 'image/avif' ? hdrToolchain : undefined;
              if (!format && !hdr) return { kind: 'uninspectable' } as const;
              const opened = yield* storage
                .read(work.sourceId, work.assetId, options.timeoutMs)
                .pipe(Effect.mapError((error) => failure('read-source')(error.cause)));
              if (hdr)
                return yield* inspectHdrAvifSource({
                  toolchain: hdr,
                  facts: work.facts,
                  input: opened.bytes,
                  animationLimits: options.animationLimits,
                  reserve: options.stagedBudget?.reserve ?? (() => () => undefined),
                  stagingDir: options.stagingDir,
                }).pipe(Effect.ensuring(opened.close()));
              const result = yield* execute(
                opened.bytes,
                JSON.stringify({
                  format,
                  byteLength: work.facts.byteLength,
                  digest: work.facts.digest,
                  pixels:
                    work.facts.width * work.facts.height * (work.facts.animation?.frames ?? 1),
                })
              ).pipe(Effect.ensuring(opened.close()));
              return 'uninspectable' in result
                ? ({ kind: 'uninspectable' } as const)
                : ({ kind: 'inspected', facts: result.facts } satisfies InspectionOutcome);
            }).pipe(
              // One deadline spans reading the bytes and the child. Expiry interrupts the
              // work, so the child is reaped before the native slot is released.
              Effect.timeoutOrElse({
                duration: options.timeoutMs,
                orElse: () =>
                  Effect.fail(
                    failure('inspect-supplementary')(
                      new SupplementaryInspectionError({ message: 'Deadline elapsed' })
                    )
                  ),
              }),
              // Source storage reports its own read failures. The failure is logged as a Cause
              // so structured loggers keep the error chain rather than an empty object.
              Effect.tapError((error) =>
                error.operation === 'read-source'
                  ? Effect.void
                  : Effect.logWarning(
                      'Supplementary inspection failed',
                      { sourceId: work.sourceId, operation: error.operation },
                      Cause.fail(error)
                    )
              )
            );
            return yield* (reserved ? inspection : reserve(inspection)).pipe(
              Effect.withSpan('asset.inspection.inspect-supplementary')
            );
          }),
      });
    })
  );
}
