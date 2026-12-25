import { Duration, Effect, Layer } from 'effect';
import { TestClock } from 'effect/testing';
import { expect, it } from 'vitest';
import {
  AnalysisInputs,
  analysisLayer,
  AnalyzeSource,
  DeletedAssets,
  deletedAssetsLayer,
  MeasurementRecords,
  SourceColorEvents,
  SourceMeasurements,
  type AnalysisRequest,
  type InputState,
  type RecordedMeasurement,
} from '../src/capabilities/analysis/index.js';
import { ExtractionUnavailable } from '../src/capabilities/extraction/index.js';
import { measuredSource, measurementRecordsContract } from './contracts/measurement-records.js';
import { controlledMeasurements } from './fixtures/controlled-measurements.js';
import { measuredImage } from './fixtures/measurements.js';
import { capabilityTests, drivenAdapterUnitTests } from './helpers/tags.js';

const request: AnalysisRequest = {
  analysisInputId: 'analysis_1',
  assetId: 'asset_1',
  sourceId: 'source_first',
  occurrence: { source: 'https://wallpaperdb/asset', id: 'analysis_1' },
  timestamp: '2026-12-24T10:00:00.000Z',
};
const bytes = new TextEncoder().encode('first default');
const source = measuredSource(request.assetId, request.sourceId);

const controlled = controlledMeasurements();
measurementRecordsContract(drivenAdapterUnitTests, (use) => Effect.runPromise(use(controlled)));

function harness() {
  const records = controlledMeasurements();
  const published: { sourceId: string; measured: RecordedMeasurement }[] = [];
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
        Layer.succeed(MeasurementRecords, records),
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
    expect(f.published).toEqual([
      { sourceId: 'source_first', measured: { ...measuredImage('red'), revision: 1 } },
    ]);
    expect(await Effect.runPromise(f.records.find(source))).toEqual({
      ...measuredImage('red'),
      revision: 1,
    });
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
  f.input.onMeasure = () => Effect.runSync(f.records.record(source, measuredImage('dark-red')));
  await f.analyze();
  expect(f.published.map((p) => p.measured)).toEqual([
    { ...measuredImage('dark-red'), revision: 1 },
  ]);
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

it(
  'drops the measurements of an Asset once Asset says it is deleted',
  capabilityTests,
  async () => {
    const f = harness();
    await f.analyze();
    f.input.state = 'deleted';
    expect(await f.analyze()).toEqual({ _tag: 'Denied' });
    expect(await Effect.runPromise(f.records.assets())).toEqual([]);
    expect(f.published).toHaveLength(1);
  }
);

it.each([
  ['before its first analysis', false],
  ['while its Source is measured', true],
])(
  'neither records nor publishes when a deletion arrives %s, although Asset still offers the bytes',
  capabilityTests,
  async (_name, measuring) => {
    const f = harness();
    const forget = () => Effect.runSync(f.records.forget([request.assetId], new Date(0)));
    if (measuring) f.input.onMeasure = forget;
    else forget();
    for (let attempt = 0; attempt < 2; attempt++)
      expect(await f.analyze()).toEqual({ _tag: 'Denied' });
    expect(f.measuredBytes).toHaveLength(measuring ? 1 : 0);
    expect(f.published).toEqual([]);
    expect(await Effect.runPromise(f.records.assets())).toEqual([]);
  }
);

it('forgets any number of deleted Assets and leaves the others', capabilityTests, async () => {
  const f = harness();
  const ids = Array.from({ length: 1201 }, (_, index) => `asset-${index}`);
  for (const id of [...ids, 'live'])
    Effect.runSync(f.records.record(measuredSource(id), measuredImage('red')));
  const run = <A, E>(use: (assets: DeletedAssets) => Effect.Effect<A, E>) =>
    Effect.runPromise(
      DeletedAssets.use(use).pipe(
        Effect.provide(
          deletedAssetsLayer.pipe(Layer.provide(Layer.succeed(MeasurementRecords, f.records)))
        )
      )
    );
  expect(await run((assets) => assets.forget([...ids, 'unknown']))).toBe(1201);
  expect(await run((assets) => assets.forget(ids))).toBe(0);
  expect(await run((assets) => assets.measured())).toEqual(['live']);
});

it(
  'sweeps a deletion after 28 days, and an older input is still refused',
  capabilityTests,
  async () => {
    const f = harness();
    const removed = await Effect.runPromise(
      Effect.gen(function* () {
        const assets = yield* DeletedAssets;
        yield* assets.forget([request.assetId]);
        yield* TestClock.adjust(Duration.millis(28 * 86_400_000 - 1));
        const early = yield* assets.sweep();
        yield* TestClock.adjust('1 millis');
        return [early, yield* assets.sweep()];
      }).pipe(
        Effect.provide(
          deletedAssetsLayer.pipe(
            Layer.provide(Layer.succeed(MeasurementRecords, f.records)),
            Layer.provideMerge(TestClock.layer())
          )
        )
      )
    );
    expect(removed).toEqual([0, 1]);

    f.input.state = 'deleted';
    expect(await f.analyze()).toEqual({ _tag: 'Denied' });
    expect(f.published).toEqual([]);
    expect(await Effect.runPromise(f.records.newest({ after: undefined, limit: 10 }))).toEqual([]);
    expect(await Effect.runPromise(f.records.find(source))).toBe('deleted');
  }
);
