import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { Cause, Context, Data, Effect, Layer } from 'effect';
import { z } from 'zod';
import {
  InspectionFailure,
  type InspectionOutcome,
  SupplementaryInspector,
} from '../../capabilities/inspection/index.js';
import { SourceBytes } from '../../capabilities/sources/index.js';
import { NativeWork, nativeChild, nativeWorkerPath } from '../native/index.js';

const outcomeSchema = z.union([
  z.object({ uninspectable: z.literal(true) }).strict(),
  z
    .object({
      facts: z
        .object({
          range: z.enum(['sdr', 'hdr']).nullable(),
          gamut: z.enum(['srgb', 'p3', 'rec2020']).nullable(),
          depth: z
            .object({ kind: z.literal('single'), bits: z.number().int().min(1).max(32) })
            .strict()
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
}
/** Whether the current fiber already holds this inspector's background slot. */
const Reserved = Context.Reference<boolean>('asset/inspection/NativeSlotReserved', {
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
      const execute = (input: AsyncIterable<Uint8Array>, argument: string) =>
        Effect.scoped(
          Effect.gen(function* () {
            const child = yield* nativeChild(path, argument);
            return yield* Effect.tryPromise({
              try: async (signal) => {
                signal.addEventListener('abort', child.kill, { once: true });
                if (signal.aborted) child.kill();
                const output: Buffer[] = [];
                let size = 0;
                child.process.stdout.on('data', (chunk: Buffer) => {
                  size += chunk.length;
                  if (size > maxOutputBytes) child.kill();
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
                  if (code !== 0 || signal.aborted || size > maxOutputBytes)
                    throw new SupplementaryInspectionError({
                      message: 'Supplementary inspection did not finish',
                      cause: { code, aborted: signal.aborted, oversize: size > maxOutputBytes },
                    });
                  return outcomeSchema.parse(JSON.parse(Buffer.concat(output).toString('utf8')));
                } finally {
                  signal.removeEventListener('abort', child.kill);
                }
              },
              catch: failure('inspect-supplementary'),
            });
          })
        );
      const reserve = <A, E, R>(work: Effect.Effect<A, E, R>) =>
        native.run('background', Effect.provideService(work, Reserved, true));
      return SupplementaryInspector.of({
        reserve,
        inspect: (work) =>
          Effect.gen(function* () {
            const reserved = yield* Reserved;
            const inspection = Effect.gen(function* () {
              const format = formats[work.facts.mimeType];
              if (!format) return { kind: 'uninspectable' } as const;
              const opened = yield* storage
                .read(work.sourceId, work.assetId, options.timeoutMs)
                .pipe(Effect.mapError((error) => failure('read-source')(error.cause)));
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
              ),
              Effect.withSpan('asset.inspection.inspect-supplementary')
            );
            return yield* reserved ? inspection : reserve(inspection);
          }),
      });
    })
  );
}
