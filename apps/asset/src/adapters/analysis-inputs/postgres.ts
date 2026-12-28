import { withPostgresClient } from '@wallpaperdb/connections/postgres';
import { databaseFailure } from '@wallpaperdb/telemetry';
import { logs, SeverityNumber } from '@opentelemetry/api-logs';
import { and, asc, eq, isNull } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import { Context, Effect, Layer } from 'effect';
import { Pool } from 'pg';
import {
  AnalysisInputOutbox,
  AnalysisInputStore,
  type AnalysisAdmission,
  type AnalysisInputOutboxPort,
  type AnalysisInputStorePort,
} from '../../capabilities/analysis-inputs/index.js';
import { SourceFailure } from '../../capabilities/sources/index.js';
import {
  analysisInputs,
  immutableSources,
  ownedAssets,
  sourceCleanup,
  sourceReads,
} from '../../db/schema.js';

type Database = ReturnType<typeof drizzle>;
type Transaction = Parameters<Parameters<Database['transaction']>[0]>[0];
type Request = Parameters<AnalysisInputStorePort['admit']>[0];

async function admit(tx: Transaction, request: Request): Promise<AnalysisAdmission> {
  const [bound] = await tx
    .select()
    .from(analysisInputs)
    .where(
      and(
        eq(analysisInputs.id, request.analysisInputId),
        eq(analysisInputs.purpose, request.purpose)
      )
    );
  if (!bound) return { kind: 'unknown' };
  // Cleanup claims and deletion take the same lock before they decide.
  const [asset] = await tx
    .select({ deletedAt: ownedAssets.deletedAt })
    .from(ownedAssets)
    .where(eq(ownedAssets.id, bound.assetId))
    .for('update');
  if (!asset || asset.deletedAt !== null) return { kind: 'deleted' };
  const [source] = await tx
    .select()
    .from(immutableSources)
    .where(
      and(eq(immutableSources.id, bound.sourceId), eq(immutableSources.assetId, bound.assetId))
    );
  const [cleanup] = await tx
    .select({ status: sourceCleanup.status })
    .from(sourceCleanup)
    .where(eq(sourceCleanup.id, `source:${bound.sourceId}`));
  if (
    !source ||
    (source.evidenceExpiresAt !== null && source.evidenceExpiresAt.getTime() <= request.now) ||
    (cleanup && cleanup.status !== 'pending')
  )
    return { kind: 'unavailable' };
  if (request.protection)
    await tx.insert(sourceReads).values({
      id: request.protection.readId,
      assetId: bound.assetId,
      sourceId: bound.sourceId,
      expiresAt: new Date(request.protection.expiresAt),
    });
  const { mimeType, byteLength, digest } = source.facts;
  return {
    kind: 'available',
    input: {
      analysisInputId: bound.id,
      assetId: bound.assetId,
      sourceId: bound.sourceId,
      facts: { mimeType, byteLength, digest },
    },
  };
}

export function analysisInputPostgresLayer(options: { readonly databaseUrl: string }) {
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
            logs.getLogger('asset.analysis-inputs').emit({
              severityNumber: SeverityNumber.ERROR,
              body: 'Idle analysis input database connection failed',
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
          catch: (cause) => new SourceFailure({ operation, cause: databaseFailure(cause) }),
        }).pipe(
          Effect.tapError((error) =>
            Effect.logError('Analysis input persistence failed', {
              operation,
              cause: error.cause,
            })
          ),
          Effect.withSpan(`asset.analysis-inputs.database.${operation}`)
        );
      const store: AnalysisInputStorePort = {
        admit: (request) => run('admit', (db) => db.transaction((tx) => admit(tx, request))),
      };
      const outbox: AnalysisInputOutboxPort = {
        pending: (limit) =>
          run('pending', async (db) => {
            const rows = await db
              .select()
              .from(analysisInputs)
              .where(isNull(analysisInputs.publishedAt))
              .orderBy(asc(analysisInputs.acceptedAt), asc(analysisInputs.id))
              .limit(limit);
            return rows.map((row) => ({
              analysisInputId: row.id,
              assetId: row.assetId,
              sourceId: row.sourceId,
              purpose: row.purpose,
              acceptedAt: row.acceptedAt.toISOString(),
              context: row.context,
            }));
          }),
        published: (analysisInputId) =>
          run('published', async (db) => {
            await db
              .update(analysisInputs)
              .set({ publishedAt: new Date() })
              .where(
                and(eq(analysisInputs.id, analysisInputId), isNull(analysisInputs.publishedAt))
              );
          }),
      };
      return Context.make(AnalysisInputStore, store).pipe(Context.add(AnalysisInputOutbox, outbox));
    })
  );
}
