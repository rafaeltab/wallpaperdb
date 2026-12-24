import {
  createDefaultTesterBuilder,
  DockerTesterBuilder,
  PostgresTesterBuilder,
} from '@wallpaperdb/test-utils';
import { Effect } from 'effect';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MeasurementsHealth, measurementRecordsLayer } from '../src/adapters/measurements/index.js';
import { MeasurementRecords } from '../src/capabilities/analysis/index.js';
import { measuredSource, measurementRecordsContract } from './contracts/measurement-records.js';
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
measurementRecordsContract(drivenAdapterIntegrationTests, (use) => records(use));

describe('PostgreSQL measurement records', drivenAdapterIntegrationTests, () => {
  it('reports a store it cannot read as unavailable, never as an absent record', async () => {
    await records((store) => store.record(measuredSource('corrupted'), measuredImage('red')));
    await tester.postgres.query(
      `UPDATE color_measurements SET original_sha256 = 'invalid' WHERE asset_id = 'corrupted'`
    );
    const unreachable = 'postgresql://postgres:postgres@127.0.0.1:1/unreachable';
    for (const url of [databaseUrl, unreachable])
      expect(
        await records((store) => store.find(measuredSource('corrupted')).pipe(Effect.flip), url)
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
