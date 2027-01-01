import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Effect } from 'effect';
import { z } from 'zod';
import {
  maxHdrSourcePixels,
  type PictureCropJob,
  type PictureCropResult,
  type SourceFacts,
  SourceFailure,
} from '../../capabilities/sources/index.js';
import { type ActiveNative, nativeWorkerPath, runNativeChild } from '../native/index.js';
import { failedPersistently } from './worker-exits.js';

export const isGainMapJpeg = (facts: SourceFacts) => /^gain-map-.+-jpeg$/.test(facts.model);

const positive = z.number().int().positive();
const outcome = z.union([
  z.object({ limitExceeded: z.literal(true) }).strict(),
  z.object({ unsupported: z.literal(true) }).strict(),
  z
    .object({
      facts: z
        .object({
          model: z.string().min(1),
          mimeType: z.literal('image/jpeg'),
          width: positive,
          height: positive,
          hasAlpha: z.boolean(),
          orientation: positive,
          byteLength: positive,
          digest: z.string().regex(/^[a-f0-9]{64}$/),
        })
        .strict(),
    })
    .strict(),
]);

/** Crops a gain-map JPEG in an isolated worker, leaving its output in the crop's directory. */
export const cropGainMapJpeg = ({
  job,
  dir,
  operation,
  active,
}: {
  readonly job: PictureCropJob;
  readonly dir: string;
  readonly operation: string;
  readonly active: Set<ActiveNative>;
}): Effect.Effect<PictureCropResult, SourceFailure> =>
  Effect.gen(function* () {
    const outputPath = join(dir, 'output');
    const { facts, pixels, size, maxOutputBytes } = job;
    const result = yield* runNativeChild({
      path: nativeWorkerPath('gain-map-crop-worker', import.meta.url),
      argument: JSON.stringify({
        sourceByteLength: facts.byteLength,
        sourceDigest: facts.digest,
        sourceWidth: facts.width,
        sourceHeight: facts.height,
        maxMapPixels: maxHdrSourcePixels,
        crop: pixels,
        size,
        maxOutputBytes,
        outputPath,
      }),
      input: job.bytes,
      maxStdoutBytes: 4096,
      parse: (stdout) => outcome.parse(JSON.parse(stdout.toString('utf8'))),
      onError: (cause) =>
        new SourceFailure({
          operation,
          cause,
          ...(failedPersistently(cause) ? { persistent: true as const } : {}),
        }),
      active,
    });
    if ('limitExceeded' in result) return { kind: 'output-limit-exceeded' } as const;
    if ('unsupported' in result) return { kind: 'unsupported-source-model' } as const;
    const bytes = yield* Effect.tryPromise({
      try: () => readFile(outputPath),
      catch: (cause) => new SourceFailure({ operation, cause }),
    });
    return { kind: 'cropped', bytes, facts: result.facts };
  });
