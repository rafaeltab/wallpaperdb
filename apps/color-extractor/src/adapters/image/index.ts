import { createHash } from 'node:crypto';
import { Data, Effect, Layer, Semaphore } from 'effect';
import { SourceMeasurements } from '../../capabilities/analysis/index.js';
import { ExtractionUnavailable, measurePixels } from '../../capabilities/extraction/index.js';
import { decodePixels } from './process.js';

class ImageTimeoutError extends Data.TaggedError('ImageTimeoutError')<{
  readonly message: string;
}> {}

export const measurementsFromImage = Effect.fn('color-extraction.image.measure')(function* (
  bytes: Uint8Array
) {
  const pixels = yield* decodePixels(bytes);
  return {
    measurements: measurePixels(pixels),
    originalSha256: createHash('sha256').update(bytes).digest('hex'),
  };
});

/** Bounds native work to one image at a time and each image to 100 seconds. */
const boundedWork = <A>(
  nativeWork: Semaphore.Semaphore,
  work: Effect.Effect<A, ExtractionUnavailable>
) =>
  nativeWork.withPermit(work).pipe(
    Effect.timeoutOrElse({
      duration: '100 seconds',
      orElse: () =>
        Effect.fail(
          new ExtractionUnavailable({
            operation: 'extract-image',
            cause: new ImageTimeoutError({ message: 'Image extraction exceeded 100 seconds' }),
          })
        ).pipe(
          Effect.tapError((error) =>
            Effect.logError('Image extraction timed out', { cause: error.cause })
          )
        ),
    })
  );

export function imageLayer(): Layer.Layer<SourceMeasurements> {
  return Layer.effect(
    SourceMeasurements,
    Effect.gen(function* () {
      const nativeWork = yield* Semaphore.make(1);
      return SourceMeasurements.of({
        measure: (bytes) => boundedWork(nativeWork, measurementsFromImage(bytes)),
      });
    })
  );
}
