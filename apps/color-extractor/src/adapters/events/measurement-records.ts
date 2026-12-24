import { createHash } from 'node:crypto';
import { ColorMeasurementsSchema } from '@wallpaperdb/events';
import { Effect, Layer } from 'effect';
import { StorageType } from 'nats';
import { z } from 'zod';
import { MeasurementRecords, type MeasuredSource } from '../../capabilities/analysis/index.js';
import {
  colorAlgorithmRevision,
  ExtractionUnavailable,
} from '../../capabilities/extraction/index.js';
import { broker } from './broker-operation.js';
import { NatsBroker } from './broker.js';

const bucket = 'COLOR_MEASUREMENTS';
const recordSchema = z
  .object({
    assetId: z.string().min(1),
    sourceId: z.string().min(1),
    algorithmRevision: z.literal(colorAlgorithmRevision),
    originalSha256: z.string().regex(/^[a-f0-9]{64}$/),
    measurements: ColorMeasurementsSchema,
  })
  .strict();
// Asset identities may hold characters that a bucket key cannot.
const keyOf = (source: MeasuredSource) =>
  createHash('sha256')
    .update(JSON.stringify([source.assetId, source.sourceId, source.algorithmRevision]))
    .digest('hex');

/** Keeps finished measurements in a file-backed bucket without age or size eviction. */
export const natsMeasurementRecordsLayer = Layer.effect(
  MeasurementRecords,
  Effect.gen(function* () {
    const { client } = yield* NatsBroker;
    const records = yield* broker('open-measurements', () =>
      client.views.kv(bucket, { history: 1, storage: StorageType.File })
    );
    const find = Effect.fn('colors.measurements.find')(function* (source: MeasuredSource) {
      const entry = yield* broker('find-measurements', () => records.get(keyOf(source)));
      if (!entry) return undefined;
      return yield* Effect.try({
        try: () => {
          const { originalSha256, measurements } = recordSchema.parse(entry.json());
          return { originalSha256, measurements };
        },
        catch: (cause) => new ExtractionUnavailable({ operation: 'decode-measurements', cause }),
      }).pipe(
        Effect.tapError((error) =>
          Effect.logError('Stored color measurements are invalid', { cause: error.cause })
        )
      );
    });
    return {
      find,
      record: Effect.fn('colors.measurements.record')(function* (source, measured) {
        const { originalSha256, measurements } = measured;
        const value = JSON.stringify({ ...source, originalSha256, measurements });
        return yield* Effect.tryPromise({
          try: () => records.create(keyOf(source), value),
          catch: (cause) => new ExtractionUnavailable({ operation: 'record-measurements', cause }),
        }).pipe(
          Effect.as(measured),
          // A lost response or a concurrent analysis leaves a record; the first one stands.
          Effect.catch((error) =>
            find(source).pipe(
              Effect.flatMap((kept) =>
                kept
                  ? Effect.succeed(kept)
                  : Effect.logError('Color measurements were not recorded', {
                      cause: error.cause,
                    }).pipe(Effect.andThen(Effect.fail(error)))
              )
            )
          )
        );
      }),
    };
  })
);
