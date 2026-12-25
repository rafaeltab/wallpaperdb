import { Clock, Effect, Layer } from 'effect';
import { colorAlgorithmRevision } from '../extraction/index.js';
import {
  AnalysisInputs,
  AnalyzeSource,
  DeletedAssets,
  MeasuredAssets,
  MeasurementRecords,
  SourceColorEvents,
  SourceMeasurements,
  type AnalysisRequest,
  type MeasuredSource,
} from './contract.js';

/** Each transaction holds a lock for every Asset in it. */
const batchSize = 500;
/** An event can stay 7 days in its stream, then 14 in quarantine, then 7 in the stream again. */
const deletionRetentionMs = 28 * 86_400_000;

export const deletedAssetsLayer = Layer.effect(
  DeletedAssets,
  Effect.gen(function* () {
    const records = yield* MeasurementRecords;
    return DeletedAssets.of({
      forget: Effect.fn('color-analysis.forget')(function* (assetIds: readonly string[]) {
        let forgotten = 0;
        for (let start = 0; start < assetIds.length; start += batchSize) {
          const now = new Date(yield* Clock.currentTimeMillis);
          forgotten += yield* records.forget(assetIds.slice(start, start + batchSize), now);
        }
        return forgotten;
      }),
      sweep: Effect.fn('color-analysis.sweep-deletions')(function* () {
        const until = new Date((yield* Clock.currentTimeMillis) - deletionRetentionMs);
        const removed = yield* records.removeDeletionsUntil(until);
        yield* Effect.annotateCurrentSpan('colors.deletions.removed', removed);
        return removed;
      }),
      measured: Effect.fn('color-analysis.measured')(() => records.assets()),
    });
  })
);

export const measuredAssetsLayer = Layer.effect(
  MeasuredAssets,
  Effect.gen(function* () {
    const records = yield* MeasurementRecords;
    return MeasuredAssets.of({
      list: (page) => records.newest({ ...page, limit: Math.min(Math.max(1, page.limit), 201) }),
    });
  })
);

export const analysisLayer = Layer.effect(
  AnalyzeSource,
  Effect.gen(function* () {
    const inputs = yield* AnalysisInputs;
    const measurements = yield* SourceMeasurements;
    const records = yield* MeasurementRecords;
    const events = yield* SourceColorEvents;
    const deny = Effect.fnUntraced(function* (assetId: string) {
      yield* records.forget([assetId], new Date(yield* Clock.currentTimeMillis));
      return { _tag: 'Denied' as const };
    });
    return AnalyzeSource.of({
      analyze: Effect.fn('color-analysis.analyze')(function* (request: AnalysisRequest) {
        const source: MeasuredSource = {
          assetId: request.assetId,
          sourceId: request.sourceId,
          algorithmRevision: colorAlgorithmRevision,
        };
        let measured = yield* records.find(source);
        if (!measured) {
          const input = yield* inputs.read(request);
          if (input.state === 'deleted') return yield* deny(request.assetId);
          if (input.state !== 'available') return { _tag: 'InputUnavailable' as const };
          measured = yield* records.record(source, yield* measurements.measure(input.bytes));
        }
        if (measured === 'deleted') return { _tag: 'Denied' as const };
        // Deletion may have overtaken the work. Expired bytes no longer matter once measured.
        if ((yield* inputs.state(request)) === 'deleted') return yield* deny(request.assetId);
        yield* events.publish(request, measured);
        return { _tag: 'Analyzed' as const };
      }),
    });
  })
);
