import { readFile } from 'node:fs/promises';
import {
  createDefaultTesterBuilder,
  DockerTesterBuilder,
  PostgresTesterBuilder,
} from '@wallpaperdb/test-utils';
import { Effect } from 'effect';
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MeasurementsHealth, measurementRecordsLayer } from '../src/adapters/measurements/index.js';
import { MeasurementRecords } from '../src/capabilities/analysis/index.js';
import type { ExtractionUnavailable } from '../src/capabilities/extraction/index.js';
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
    const page = { after: 'corrupte', limit: 1 };
    expect(await records((store) => store.newest(page).pipe(Effect.flip))).toMatchObject({
      _tag: 'ExtractionUnavailable',
      operation: 'newest',
    });
  });

  it('skips Assets that only have measurements from an older algorithm revision', async () => {
    await records((store) => store.record(measuredSource('zzz-older-ref'), measuredImage('red')));
    await tester.postgres.query(
      `INSERT INTO color_measurements SELECT 'zzz-older-asset', source_id, 'an-older-algorithm',
        original_sha256, measurements, measured_at, 1 FROM color_measurements
        WHERE asset_id = 'zzz-older-ref'`
    );
    const listed = await records((store) => store.newest({ after: 'zzz-older', limit: 10 }));
    expect(listed.map(({ assetId }) => assetId)).toEqual(['zzz-older-ref']);
  });

  it('removes the measurements of every algorithm, and remembers only the ID and a time', async () => {
    await records((store) => store.record(measuredSource('algorithms'), measuredImage('red')));
    await tester.postgres.query(
      `INSERT INTO color_measurements SELECT asset_id, source_id, 'an-older-algorithm', original_sha256,
        measurements, measured_at, revision + 1 FROM color_measurements WHERE asset_id = 'algorithms'`
    );
    const deletedAt = new Date('2026-12-24T10:00:00.000Z');
    expect(await records((store) => store.forget(['algorithms'], deletedAt))).toBe(1);
    expect(
      await tester.postgres.query(`SELECT 1 FROM color_measurements WHERE asset_id = 'algorithms'`)
    ).toEqual([]);
    expect(
      await tester.postgres.query(`SELECT * FROM deleted_assets WHERE asset_id = 'algorithms'`)
    ).toEqual([{ asset_id: 'algorithms', deleted_at: deletedAt }]);
  });

  it('waits for a deletion in progress before it records', async () => {
    const pool = new Pool({ connectionString: databaseUrl });
    const deletion = await pool.connect();
    try {
      await deletion.query('BEGIN');
      await deletion.query(`SELECT pg_advisory_xact_lock(hashtextextended('in-progress', 0))`);
      await deletion.query(`INSERT INTO deleted_assets VALUES ('in-progress', now())`);
      const recording = records((store) =>
        store.record(measuredSource('in-progress'), measuredImage('red'))
      );
      await expect
        .poll(async () => {
          const { rows } = await pool.query(
            `SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND NOT granted`
          );
          return rows.length;
        })
        .toBe(1);
      await deletion.query('COMMIT');
      expect(await recording).toBe('deleted');
    } finally {
      deletion.release();
      await pool.end();
    }
  });

  it.each<{
    operation: string;
    run: (store: MeasurementRecords) => Effect.Effect<unknown, ExtractionUnavailable>;
    result: unknown;
  }>([
    {
      operation: 'record',
      run: (store) => store.record(measuredSource('dropped'), measuredImage('red')),
      result: { ...measuredImage('red'), revision: 1 },
    },
    {
      operation: 'forget',
      run: (store) => store.forget(['dropped-unknown'], new Date(0)),
      result: 0,
    },
    {
      operation: 'find',
      run: (store) => store.find(measuredSource('dropped-missing')),
      result: undefined,
    },
  ])(
    'fails only the $operation whose connection drops, so the next one succeeds',
    async ({ operation, run, result }) => {
      const pool = new Pool({ connectionString: databaseUrl });
      const blocker = await pool.connect();
      try {
        await blocker.query('BEGIN');
        await blocker.query('LOCK TABLE deleted_assets IN ACCESS EXCLUSIVE MODE');
        const outcome = records((store) =>
          Effect.gen(function* () {
            const failure = yield* run(store).pipe(Effect.flip);
            yield* Effect.promise(() => blocker.query('ROLLBACK'));
            return { failure, next: yield* run(store) };
          })
        );
        await expect
          .poll(async () => {
            const { rowCount } = await pool.query(
              `SELECT pg_terminate_backend(pid) FROM pg_stat_activity
                WHERE wait_event_type = 'Lock' AND query LIKE '%deleted_assets%'
                AND pid <> pg_backend_pid()`
            );
            return rowCount;
          })
          .toBe(1);
        expect(await outcome).toMatchObject({
          failure: { _tag: 'ExtractionUnavailable', operation },
          next: result,
        });
      } finally {
        blocker.release(true);
        await pool.end();
      }
    }
  );

  it('numbers measurements from before revisions in the order they were made', async () => {
    await tester.postgres.query('CREATE DATABASE before_revisions');
    const url = new URL(databaseUrl);
    url.pathname = '/before_revisions';
    const pool = new Pool({ connectionString: url.href });
    try {
      const migrate = async (name: string) => pool.query(await readFile(`drizzle/${name}`, 'utf8'));
      await migrate('0000_color-measurements.sql');
      const { originalSha256, measurements } = measuredImage('red');
      const { algorithmRevision } = measuredSource('any');
      for (const [assetId, sourceId, measuredAt] of [
        ['upgraded', 'a-later', '2026-12-02'],
        ['upgraded', 'b-earlier', '2026-12-01'],
        ['alone', 'only', '2026-12-03'],
      ])
        await pool.query('INSERT INTO color_measurements VALUES ($1, $2, $3, $4, $5, $6)', [
          assetId,
          sourceId,
          algorithmRevision,
          originalSha256,
          JSON.stringify(measurements),
          measuredAt,
        ]);

      await migrate('0001_measurement-revisions.sql');
      await migrate('0002_deleted-assets.sql');
    } finally {
      await pool.end();
    }
    const found = (assetId: string, sourceId: string) =>
      records((store) => store.find(measuredSource(assetId, sourceId)), url.href);
    expect(await found('upgraded', 'b-earlier')).toEqual({ ...measuredImage('red'), revision: 1 });
    expect(await found('upgraded', 'a-later')).toMatchObject({ revision: 2 });
    expect(await found('alone', 'only')).toMatchObject({ revision: 1 });
    expect(
      await records(
        (store) => store.record(measuredSource('upgraded', 'new'), measuredImage('red')),
        url.href
      )
    ).toMatchObject({ revision: 3 });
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
