import {
  createDefaultTesterBuilder,
  DockerTesterBuilder,
  PostgresTesterBuilder,
} from '@wallpaperdb/test-utils';
import { Effect } from 'effect';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MeasurementsHealth, measurementRecordsLayer } from '../src/adapters/measurements/index.js';
import { type MeasuredSource, MeasurementRecords } from '../src/capabilities/analysis/index.js';
import { colorAlgorithmRevision } from '../src/capabilities/extraction/index.js';
import { migrateMeasurements } from './fixtures/database.js';
import { measuredImage } from './fixtures/measurements.js';
import { drivenAdapterIntegrationTests } from './helpers/tags.js';

const Tester = createDefaultTesterBuilder()
  .with(DockerTesterBuilder)
  .with(PostgresTesterBuilder)
  .build();
const tester = new Tester().withPostgres();
let databaseUrl: string;
beforeAll(async () => {
  await tester.setup();
  databaseUrl = tester.postgres.config.connectionStrings.fromHost;
  await migrateMeasurements(databaseUrl);
}, 60000);
afterAll(() => tester.destroy());

/** Every call opens its own connections, as another process would. */
const records = <A, E>(
  use: (records: MeasurementRecords) => Effect.Effect<A, E>,
  url = databaseUrl
) =>
  Effect.runPromise(
    MeasurementRecords.use(use).pipe(
      Effect.provide(measurementRecordsLayer({ databaseUrl: url })),
      Effect.scoped
    )
  );
const source = (assetId: string, sourceId = 'first'): MeasuredSource => ({
  assetId,
  sourceId,
  algorithmRevision: colorAlgorithmRevision,
});
const red = measuredImage('red');
const other = { ...red, originalSha256: 'b'.repeat(64) };

describe('PostgreSQL measurement records', drivenAdapterIntegrationTests, () => {
  it('returns the exact measurements to a later process', async () => {
    expect(await records((store) => store.find(source('kept')))).toBeUndefined();
    expect(await records((store) => store.record(source('kept'), red))).toEqual(red);
    expect(await records((store) => store.find(source('kept')))).toEqual(red);
  });

  it('keeps the first record of a Source through concurrent and later analyses', async () => {
    const results = await Promise.all(
      [red, other, red, other].map((measured) =>
        records((store) => store.record(source('raced'), measured))
      )
    );
    const [first] = results;
    expect(results).toEqual(results.map(() => first));
    expect(await records((store) => store.record(source('raced'), other))).toEqual(first);
    expect(await records((store) => store.find(source('raced')))).toEqual(first);
  });

  it('never answers for another Source or another Asset', async () => {
    await records((store) => store.record(source('scoped'), red));
    expect(await records((store) => store.find(source('scoped', 'second')))).toBeUndefined();
    expect(await records((store) => store.find(source('neighbor')))).toBeUndefined();
  });

  it('reports a store it cannot read as unavailable, never as an absent record', async () => {
    await records((store) => store.record(source('corrupted'), red));
    await tester.postgres.query(
      `UPDATE color_measurements SET original_sha256 = 'invalid' WHERE asset_id = 'corrupted'`
    );
    const unreachable = 'postgresql://postgres:postgres@127.0.0.1:1/unreachable';
    for (const url of [databaseUrl, unreachable])
      expect(
        await records((store) => store.find(source('corrupted')).pipe(Effect.flip), url)
      ).toMatchObject({ _tag: 'ExtractionUnavailable', operation: 'find' });
  });

  it.each([
    ['a reachable database', () => databaseUrl, true],
    ['an unreachable database', () => 'postgresql://postgres:postgres@127.0.0.1:1/none', false],
  ])('reports the health of %s', async (_name, url, healthy) => {
    expect(
      await Effect.runPromise(
        MeasurementsHealth.use((health) => health.check()).pipe(
          Effect.provide(measurementRecordsLayer({ databaseUrl: url() })),
          Effect.scoped
        )
      )
    ).toBe(healthy);
  });
});
