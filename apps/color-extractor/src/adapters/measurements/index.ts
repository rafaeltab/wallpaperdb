import { logs, SeverityNumber } from '@opentelemetry/api-logs';
import { withPostgresClient } from '@wallpaperdb/connections/postgres';
import { ColorMeasurementsSchema } from '@wallpaperdb/events';
import { and, asc, desc, eq, gt, lte, max, sql } from 'drizzle-orm';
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
import { colorMeasurements, deletedAssets } from '../../db/schema.js';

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
): Promise<RecordedMeasurement | 'deleted' | undefined> {
  const [deleted] = await db
    .select({ assetId: deletedAssets.assetId })
    .from(deletedAssets)
    .where(eq(deletedAssets.assetId, source.assetId));
  if (deleted) return 'deleted';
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
 * statement sees what the previous holder committed. The order prevents deadlocks. */
const lockAssets = (tx: Transaction, assetIds: readonly string[]) =>
  tx.execute(sql`SELECT pg_advisory_xact_lock(key) FROM (
    SELECT DISTINCT hashtextextended(id, 0) AS key FROM unnest(${sql.param(assetIds)}::text[]) AS id
    ORDER BY key
  ) AS keys`);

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
      const run = <A>(operation: string, work: (db: Database) => Promise<A>) =>
        Effect.tryPromise({
          try: () => withPostgresClient(pool, (client) => work(drizzle(client))),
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
        find: (source) => run('find', (db) => stored(db, source)),
        record: (source, { originalSha256, measurements }) =>
          run('record', (db) =>
            db.transaction(async (tx) => {
              await lockAssets(tx, [source.assetId]);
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
        forget: (assetIds, now) =>
          run('forget', (db) =>
            db.transaction(async (tx) => {
              await lockAssets(tx, assetIds);
              await tx.execute(
                sql`INSERT INTO ${deletedAssets} SELECT id, ${now.toISOString()}::timestamptz
                  FROM unnest(${sql.param(assetIds)}::text[]) AS id ON CONFLICT DO NOTHING`
              );
              const removed = await tx
                .delete(colorMeasurements)
                .where(sql`${colorMeasurements.assetId} = ANY(${sql.param(assetIds)}::text[])`)
                .returning({ assetId: colorMeasurements.assetId });
              return new Set(removed.map(({ assetId }) => assetId)).size;
            })
          ),
        removeDeletionsUntil: (until) =>
          run('remove-deletions', async (db) => {
            const { rowCount } = await db
              .delete(deletedAssets)
              .where(lte(deletedAssets.deletedAt, until));
            return rowCount ?? 0;
          }),
        assets: () =>
          run('assets', async (db) => {
            const rows = await db
              .selectDistinct({ assetId: colorMeasurements.assetId })
              .from(colorMeasurements);
            return rows.map(({ assetId }) => assetId);
          }),
        newest: ({ after, limit }) =>
          run('newest', async (db) => {
            const rows = await db
              .selectDistinctOn([colorMeasurements.assetId])
              .from(colorMeasurements)
              .where(
                and(
                  eq(colorMeasurements.algorithmRevision, colorAlgorithmRevision),
                  after === undefined ? undefined : gt(colorMeasurements.assetId, after)
                )
              )
              .orderBy(asc(colorMeasurements.assetId), desc(colorMeasurements.revision))
              .limit(limit);
            return rows.map((row) => {
              const { originalSha256, measurements, revision } = recordSchema.parse(row);
              return {
                assetId: row.assetId,
                sourceId: row.sourceId,
                measuredAt: row.measuredAt.toISOString(),
                originalSha256,
                measurements,
                revision,
              };
            });
          }),
      };
      const health: MeasurementsHealth = {
        check: () =>
          run('check', (db) => db.execute(sql`SELECT 1`)).pipe(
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
