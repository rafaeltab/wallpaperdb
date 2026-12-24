import { Effect, Layer } from 'effect';
import { expect, it } from 'vitest';
import {
  AnalysisInputs,
  analysisLayer,
  AnalyzeSource,
  MeasurementRecords,
  SourceColorEvents,
  SourceMeasurements,
  type AnalysisRequest,
  type InputState,
  type MeasuredSource,
} from '../src/capabilities/analysis/index.js';
import { ExtractionUnavailable, type MeasuredImage } from '../src/capabilities/extraction/index.js';
import { measuredImage } from './fixtures/measurements.js';
import { capabilityTests } from './helpers/tags.js';

const request: AnalysisRequest = {
  analysisInputId: 'analysis_1',
  assetId: 'asset_1',
  sourceId: 'source_first',
  occurrence: { source: 'https://wallpaperdb/asset', id: 'analysis_1' },
  timestamp: '2026-12-24T10:00:00.000Z',
};
const bytes = new TextEncoder().encode('first default');
const keyOf = (source: MeasuredSource) =>
  [source.assetId, source.sourceId, source.algorithmRevision].join('/');

function harness() {
  const records = new Map<string, MeasuredImage>();
  const published: { sourceId: string; measured: MeasuredImage }[] = [];
  const measuredBytes: Uint8Array[] = [];
  const input: { state: InputState; failure?: ExtractionUnavailable; onMeasure?: () => void } = {
    state: 'available',
  };
  const answer = <A>(value: () => A) =>
    Effect.suspend(() => (input.failure ? Effect.fail(input.failure) : Effect.succeed(value())));
  const layer = analysisLayer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(AnalysisInputs, {
          read: () =>
            answer(() =>
              input.state === 'available' ? { state: input.state, bytes } : { state: input.state }
            ),
          state: () => answer(() => input.state),
        }),
        Layer.succeed(SourceMeasurements, {
          measure: (content) =>
            Effect.sync(() => {
              measuredBytes.push(content);
              input.onMeasure?.();
              return measuredImage('red');
            }),
        }),
        Layer.succeed(MeasurementRecords, {
          find: (source) => Effect.sync(() => records.get(keyOf(source))),
          record: (source, measured) =>
            Effect.sync(() => {
              const kept = records.get(keyOf(source)) ?? measured;
              records.set(keyOf(source), kept);
              return kept;
            }),
        }),
        Layer.succeed(SourceColorEvents, {
          publish: ({ sourceId }, measured) =>
            Effect.sync(() => {
              published.push({ sourceId, measured });
            }),
        })
      )
    )
  );
  return {
    records,
    published,
    measuredBytes,
    input,
    analyze: () =>
      Effect.runPromise(
        AnalyzeSource.use((analyzer) => analyzer.analyze(request)).pipe(Effect.provide(layer))
      ),
  };
}

it(
  'measures the bound bytes and publishes them for exactly that Source',
  capabilityTests,
  async () => {
    const f = harness();
    expect(await f.analyze()).toEqual({ _tag: 'Analyzed' });
    expect(f.measuredBytes).toEqual([bytes]);
    expect(f.published).toEqual([{ sourceId: 'source_first', measured: measuredImage('red') }]);
    expect([...f.records.keys()]).toEqual(['asset_1/source_first/shade-hue-256-v1']);
  }
);

it('replays the original measurements after the input bytes expired', capabilityTests, async () => {
  const f = harness();
  await f.analyze();
  f.input.state = 'unavailable';
  expect(await f.analyze()).toEqual({ _tag: 'Analyzed' });
  expect(f.measuredBytes).toHaveLength(1);
  expect(f.published[1]).toEqual(f.published[0]);
});

it('publishes the measurements another analysis recorded first', capabilityTests, async () => {
  const f = harness();
  f.input.onMeasure = () =>
    f.records.set('asset_1/source_first/shade-hue-256-v1', measuredImage('dark-red'));
  await f.analyze();
  expect(f.published.map((p) => p.measured)).toEqual([measuredImage('dark-red')]);
});

it.each([
  { state: 'unavailable', outcome: 'InputUnavailable' },
  { state: 'deleted', outcome: 'Denied' },
] as const)(
  'ends as $outcome without measuring when the input is $state',
  capabilityTests,
  async ({ state, outcome }) => {
    const f = harness();
    f.input.state = state;
    expect(await f.analyze()).toEqual({ _tag: outcome });
    expect(f.measuredBytes).toEqual([]);
    expect(f.published).toEqual([]);
  }
);

it('publishes nothing when the Asset is deleted while measuring', capabilityTests, async () => {
  const f = harness();
  f.input.onMeasure = () => {
    f.input.state = 'deleted';
  };
  expect(await f.analyze()).toEqual({ _tag: 'Denied' });
  expect(f.published).toEqual([]);
});

it(
  'leaves a transient input failure retryable, keeping finished measurements',
  capabilityTests,
  async () => {
    const f = harness();
    const failure = new ExtractionUnavailable({ operation: 'read', cause: 'capacity' });
    f.input.failure = failure;
    await expect(f.analyze()).rejects.toBe(failure);
    f.input.failure = undefined;
    f.input.onMeasure = () => {
      f.input.failure = failure;
    };
    await expect(f.analyze()).rejects.toBe(failure);
    expect(f.published).toEqual([]);
    f.input.failure = undefined;
    expect(await f.analyze()).toEqual({ _tag: 'Analyzed' });
    expect(f.measuredBytes).toHaveLength(1);
  }
);
