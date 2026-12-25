import { logs, SeverityNumber } from '@opentelemetry/api-logs';
import { ColorMeasurementsSchema } from '@wallpaperdb/events';
import { and, eq, max, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import { Context, Effect, Layer } from 'effect';
import { Pool } from 'pg';
import { z } from 'zod';
import {
  type MeasuredSource,
  MeasurementRecords,
  type RecordedMeasurement,
} from '../../capabilities/analysis/index.js';
import {
  colorAlgorithmRevision,
  ExtractionUnavailable,
} from '../../capabilities/extraction/index.js';
import { colorMeasurements } from '../../db/schema.js';

const recordSchema = z.object({
  algorithmRevision: z.literal(colorAlgorithmRevision),
  originalSha256: z.string().regex(/^[a-f0-9]{64}$/),
  measurements: ColorMeasurementsSchema,
  revision: z.number().int().positive(),
});

type Database = ReturnType<typeof drizzle>;
type Transaction = Parameters<Parameters<Database['transaction']>[0]>[0];

async function stored(
  db: Database | Transaction,
  source: MeasuredSource
): Promise<RecordedMeasurement | undefined> {
  const [row] = await db
    .select()
    .from(colorMeasurements)
    .where(
      and(
        eq(colorMeasurements.assetId, source.assetId),
        eq(colorMeasurements.sourceId, source.sourceId),
        eq(colorMeasurements.algorithmRevision, source.algorithmRevision)
      )
    );
  if (!row) return undefined;
  const { originalSha256, measurements, revision } = recordSchema.parse(row);
  return { originalSha256, measurements, revision };
}

/** Every change of an Asset's records takes this lock in a statement of its own, so that the next
 * statement sees what the previous holder committed. */
const lockAsset = (tx: Transaction, assetId: string) =>
  tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${assetId}, 0))`);

export interface MeasurementsHealth {
  check(): Effect.Effect<boolean>;
}
export const MeasurementsHealth = Context.Service<MeasurementsHealth>(
  'wallpaperdb.color-extractor.measurements.MeasurementsHealth'
);

export function measurementRecordsLayer(options: { readonly databaseUrl: string }) {
  return Layer.effectContext(
    Effect.gen(function* () {
      const pool = yield* Effect.acquireRelease(
        Effect.sync(() => {
          const pool = new Pool({
            connectionString: options.databaseUrl,
            max: 4,
            connectionTimeoutMillis: 5000,
            statement_timeout: 10000,
          });
          pool.on('error', (cause) =>
            logs.getLogger('color-extractor.measurements').emit({
              severityNumber: SeverityNumber.ERROR,
              body: 'Idle measurement database connection failed',
              attributes: { 'error.type': cause.name, 'error.message': cause.message },
            })
          );
          return pool;
        }),
        (pool) => Effect.promise(() => pool.end())
      );
      const db = drizzle(pool);
      const run = <A>(operation: string, work: () => Promise<A>) =>
        Effect.tryPromise({
          try: work,
          catch: (cause) => new ExtractionUnavailable({ operation, cause }),
        }).pipe(
          Effect.tapError((error) =>
            Effect.logError('Color measurement persistence failed', {
              operation,
              cause: error.cause,
            })
          ),
          Effect.withSpan(`colors.measurements.${operation}`)
        );
      const records: MeasurementRecords = {
        find: (source) => run('find', () => stored(db, source)),
        record: (source, { originalSha256, measurements }) =>
          run('record', () =>
            db.transaction(async (tx) => {
              await lockAsset(tx, source.assetId);
              const first = await stored(tx, source);
              if (first) return first;
              const [latest] = await tx
                .select({ revision: max(colorMeasurements.revision) })
                .from(colorMeasurements)
                .where(eq(colorMeasurements.assetId, source.assetId));
              const revision = (latest?.revision ?? 0) + 1;
              await tx
                .insert(colorMeasurements)
                .values({ ...source, originalSha256, measurements, revision });
              return { originalSha256, measurements, revision };
            })
          ),
      };
      const health: MeasurementsHealth = {
        check: () =>
          run('check', () => pool.query('SELECT 1')).pipe(
            Effect.as(true),
            Effect.catch(() => Effect.succeed(false))
          ),
      };
      return Context.make(MeasurementRecords, records).pipe(
        Context.add(MeasurementsHealth, health)
      );
    })
  );
}
