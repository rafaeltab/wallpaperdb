import { Effect, Layer } from 'effect';
import { colorAlgorithmRevision } from '../extraction/index.js';
import {
  AnalysisInputs,
  AnalyzeSource,
  MeasurementRecords,
  SourceColorEvents,
  SourceMeasurements,
  type AnalysisRequest,
  type MeasuredSource,
} from './contract.js';

const refusal = { deleted: 'Denied', unavailable: 'InputUnavailable' } as const;

export const analysisLayer = Layer.effect(
  AnalyzeSource,
  Effect.gen(function* () {
    const inputs = yield* AnalysisInputs;
    const measurements = yield* SourceMeasurements;
    const records = yield* MeasurementRecords;
    const events = yield* SourceColorEvents;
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
          if (input.state !== 'available') return { _tag: refusal[input.state] };
          measured = yield* records.record(source, yield* measurements.measure(input.bytes));
        }
        // Deletion may have overtaken the work. Expired bytes no longer matter once measured.
        if ((yield* inputs.state(request)) === 'deleted') return { _tag: refusal.deleted };
        yield* events.publish(request, measured);
        return { _tag: 'Analyzed' as const };
      }),
    });
  })
);
