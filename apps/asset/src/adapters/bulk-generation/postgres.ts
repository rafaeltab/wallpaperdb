import { randomUUID } from 'node:crypto';
import { logs, SeverityNumber } from '@opentelemetry/api-logs';
import { and, asc, eq, gt, inArray, isNull, lte, or, type SQL, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import { Cause, Data, Effect, Layer } from 'effect';
import { Pool } from 'pg';
import { z } from 'zod';
import {
  BulkGenerationFailure,
  BulkGenerationStore,
  type BulkGenerationStorePort,
  type Plan,
  type PlanningWork,
  type PlanScope,
  type TargetSummary,
} from '../../capabilities/bulk-generation/index.js';
import {
  assetConfiguration,
  bulkGenerationPlans,
  bulkGenerationPlanTargets,
  bulkGenerationRequests,
  materializationOutcomes,
  ownedAssets,
} from '../../db/schema.js';

interface Options {
  readonly databaseUrl: string;
  /** Covers one bounded planning page; every recorded page renews it. */
  readonly leaseMs: number;
}
type Database = ReturnType<typeof drizzle>;
type Transaction = Parameters<Parameters<Database['transaction']>[0]>[0];

class BulkGenerationPersistenceError extends Data.TaggedError('BulkGenerationPersistenceError')<{
  readonly message: string;
}> {}

const scopeSchema: z.ZodType<PlanScope> = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('asset-types'), assetTypes: z.array(z.string()) }),
  z.object({ kind: z.literal('asset-ids'), assetIds: z.array(z.string()) }),
]);
const outcomeKind = z.enum(['materialized', 'source', 'inapplicable', 'unqualified', 'failed']);

const planOfRow = (row: typeof bulkGenerationPlans.$inferSelect): Plan => ({
  planId: row.id,
  revision: row.revision,
  scope: scopeSchema.parse(row.scope),
  highWaterMark: row.highWaterMark,
  state: row.state === 'planned' ? 'planned' : 'planning',
  assets: row.assets,
  createdAt: row.createdAt,
  ...(row.plannedAt ? { plannedAt: row.plannedAt } : {}),
});
const workOfRow = (row: typeof bulkGenerationPlans.$inferSelect, leaseId: string) => ({
  planId: row.id,
  leaseId,
  scope: scopeSchema.parse(row.scope),
  revision: row.revision,
  highWaterMark: row.highWaterMark,
  cursor: row.cursor,
});

const leased = (work: PlanningWork): SQL =>
  sql`${eq(bulkGenerationPlans.id, work.planId)} AND ${eq(
    bulkGenerationPlans.leaseId,
    work.leaseId
  )} AND ${eq(bulkGenerationPlans.state, 'planning')}`;

const inScope = (scope: PlanScope) =>
  scope.kind === 'asset-types'
    ? inArray(ownedAssets.assetType, [...scope.assetTypes])
    : inArray(ownedAssets.id, [...scope.assetIds]);

async function activeRevision(tx: Transaction) {
  const [active] = await tx
    .select({ revision: assetConfiguration.materializationRevision })
    .from(assetConfiguration)
    .where(eq(assetConfiguration.id, 1))
    .for('share');
  return active?.revision ?? null;
}

async function findReplay(db: Database | Transaction, idempotencyKey: string, request: string) {
  const [recorded] = await db
    .select()
    .from(bulkGenerationRequests)
    .where(eq(bulkGenerationRequests.idempotencyKey, idempotencyKey));
  if (!recorded) return undefined;
  if (recorded.request !== request) return { kind: 'idempotency-conflict' } as const;
  const [row] = await db
    .select()
    .from(bulkGenerationPlans)
    .where(eq(bulkGenerationPlans.id, recorded.resourceId));
  if (!row) throw new BulkGenerationPersistenceError({ message: 'Plan missing' });
  return { kind: 'replayed', plan: planOfRow(row) } as const;
}

async function addSummaries(tx: Transaction, planId: string, summaries: readonly TargetSummary[]) {
  if (summaries.length === 0) return;
  await tx
    .insert(bulkGenerationPlanTargets)
    .values(summaries.map((summary) => ({ planId, ...summary })))
    .onConflictDoUpdate({
      target: [
        bulkGenerationPlanTargets.planId,
        bulkGenerationPlanTargets.assetType,
        bulkGenerationPlanTargets.target,
      ],
      set: {
        applicable: sql`${bulkGenerationPlanTargets.applicable} + excluded.applicable`,
        new: sql`${bulkGenerationPlanTargets.new} + excluded.new`,
        unchanged: sql`${bulkGenerationPlanTargets.unchanged} + excluded.unchanged`,
        retired: sql`${bulkGenerationPlanTargets.retired} + excluded.retired`,
      },
    });
}

export function bulkGenerationPostgresLayer(options: Options) {
  return Layer.effect(
    BulkGenerationStore,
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
            logs.getLogger('asset.bulk-generation').emit({
              severityNumber: SeverityNumber.ERROR,
              body: 'Idle bulk generation database connection failed',
              attributes: { 'error.type': cause.name, 'error.message': cause.message },
            })
          );
          return pool;
        }),
        (pool) => Effect.promise(() => pool.end())
      );
      const db = drizzle(pool);
      const run = <A>(operation: string, work: (db: Database) => Promise<A>) =>
        Effect.tryPromise({
          try: () => work(db),
          catch: (cause) => new BulkGenerationFailure({ operation, cause }),
        }).pipe(
          Effect.tapError((error) =>
            Effect.logError('Bulk generation persistence failed', { operation }, Cause.fail(error))
          ),
          Effect.withSpan(`asset.bulk-generation.database.${operation}`)
        );
      const claimLost = () =>
        new BulkGenerationPersistenceError({ message: 'Bulk generation planning claim lost' });

      const store: BulkGenerationStorePort = {
        create: (draft) =>
          run('create', (db) =>
            db.transaction(async (tx) => {
              const replay = () => findReplay(tx, draft.idempotencyKey, draft.request);
              const replayed = await replay();
              if (replayed) return replayed;
              if ((await activeRevision(tx)) !== draft.revision)
                return { kind: 'configuration-changed' } as const;
              const inserted = await tx
                .insert(bulkGenerationRequests)
                .values({
                  idempotencyKey: draft.idempotencyKey,
                  request: draft.request,
                  resourceId: draft.planId,
                })
                .onConflictDoNothing()
                .returning({ key: bulkGenerationRequests.idempotencyKey });
              // A concurrent equal key committed first.
              if (inserted.length === 0) {
                const concurrent = await replay();
                if (!concurrent) throw new BulkGenerationPersistenceError({ message: 'Replay' });
                return concurrent;
              }
              // Positions are drawn before their Asset commits. Waiting out in-flight creations
              // settles every position up to the mark, so planning never passes a gap that fills.
              await tx.execute(sql`LOCK TABLE ${ownedAssets} IN SHARE MODE`);
              const [{ mark } = { mark: 0 }] = await tx
                .select({ mark: sql<string>`coalesce(max(${ownedAssets.position}), 0)` })
                .from(ownedAssets);
              const [row] = await tx
                .insert(bulkGenerationPlans)
                .values({
                  id: draft.planId,
                  revision: draft.revision,
                  scope: draft.scope,
                  highWaterMark: Number(mark),
                })
                .returning();
              if (!row) throw new BulkGenerationPersistenceError({ message: 'Plan not created' });
              await addSummaries(tx, draft.planId, draft.summaries);
              return { kind: 'created', plan: planOfRow(row) } as const;
            })
          ),
        replay: (idempotencyKey, request) =>
          run('replay', (db) => findReplay(db, idempotencyKey, request)),
        active: () =>
          run('active', async (db) => {
            const [row] = await db
              .select({
                revision: assetConfiguration.materializationRevision,
                targets: assetConfiguration.materializationTargets,
              })
              .from(assetConfiguration)
              .where(eq(assetConfiguration.id, 1));
            return row?.revision
              ? { revision: row.revision, targets: row.targets ?? {} }
              : undefined;
          }),
        read: (planId) =>
          run('read', (db) =>
            db.transaction(async (tx) => {
              const [row] = await tx
                .select()
                .from(bulkGenerationPlans)
                .where(eq(bulkGenerationPlans.id, planId));
              return row
                ? { plan: planOfRow(row), activeRevision: await activeRevision(tx) }
                : undefined;
            })
          ),
        summaries: (planId, after, limit) =>
          run('summaries', async (db) => {
            const rows = await db
              .select()
              .from(bulkGenerationPlanTargets)
              .where(
                and(
                  eq(bulkGenerationPlanTargets.planId, planId),
                  after
                    ? or(
                        gt(bulkGenerationPlanTargets.assetType, after.assetType),
                        and(
                          eq(bulkGenerationPlanTargets.assetType, after.assetType),
                          gt(bulkGenerationPlanTargets.target, after.target)
                        )
                      )
                    : undefined
                )
              )
              .orderBy(
                asc(bulkGenerationPlanTargets.assetType),
                asc(bulkGenerationPlanTargets.target)
              )
              .limit(limit);
            return rows.map(({ planId: _plan, ...summary }) => summary);
          }),
        claim: (revision) =>
          run('claim', (db) =>
            db.transaction(async (tx) => {
              // A replica with another configuration never plans.
              if ((await activeRevision(tx)) !== revision) return undefined;
              const now = new Date();
              const [row] = await tx
                .select()
                .from(bulkGenerationPlans)
                .where(
                  and(
                    eq(bulkGenerationPlans.state, 'planning'),
                    eq(bulkGenerationPlans.revision, revision),
                    lte(bulkGenerationPlans.availableAt, now)
                  )
                )
                .orderBy(asc(bulkGenerationPlans.availableAt), asc(bulkGenerationPlans.id))
                .limit(1)
                .for('update', { skipLocked: true });
              if (!row) return undefined;
              const leaseId = randomUUID();
              await tx
                .update(bulkGenerationPlans)
                .set({ leaseId, availableAt: new Date(now.getTime() + options.leaseMs) })
                .where(eq(bulkGenerationPlans.id, row.id));
              return workOfRow(row, leaseId);
            })
          ),
        population: (work, limit) =>
          run('population', async (db) => {
            const assets = await db
              .select({
                assetId: ownedAssets.id,
                assetType: ownedAssets.assetType,
                position: ownedAssets.position,
              })
              .from(ownedAssets)
              .where(
                and(
                  inScope(work.scope),
                  isNull(ownedAssets.deletedAt),
                  gt(ownedAssets.position, work.cursor),
                  lte(ownedAssets.position, work.highWaterMark)
                )
              )
              .orderBy(asc(ownedAssets.position))
              .limit(limit);
            if (assets.length === 0) return [];
            const outcomes = await db
              .select({
                assetId: materializationOutcomes.assetId,
                target: materializationOutcomes.target,
                revision: materializationOutcomes.revision,
                kind: materializationOutcomes.kind,
              })
              .from(materializationOutcomes)
              .where(
                inArray(
                  materializationOutcomes.assetId,
                  assets.map((asset) => asset.assetId)
                )
              );
            return assets.map((asset) => ({
              ...asset,
              outcomes: outcomes
                .filter((outcome) => outcome.assetId === asset.assetId)
                .map(({ target, revision, kind }) => ({
                  target,
                  revision,
                  kind: outcomeKind.parse(kind),
                })),
            }));
          }),
        record: (work, page) =>
          run('record', (db) =>
            db.transaction(async (tx) => {
              const [row] = await tx
                .select()
                .from(bulkGenerationPlans)
                .where(leased(work))
                .for('update');
              if (!row) throw claimLost();
              await addSummaries(tx, work.planId, page.summaries);
              const [updated] = await tx
                .update(bulkGenerationPlans)
                .set({
                  cursor: page.cursor,
                  assets: row.assets + page.assets,
                  ...(page.done
                    ? { state: 'planned', plannedAt: new Date(), leaseId: null }
                    : { availableAt: new Date(Date.now() + options.leaseMs) }),
                })
                .where(leased(work))
                .returning();
              if (!updated) throw claimLost();
              return workOfRow(updated, work.leaseId);
            })
          ),
        release: (work) =>
          run('release', async (db) => {
            await db
              .update(bulkGenerationPlans)
              .set({ leaseId: null, availableAt: new Date() })
              .where(leased(work));
          }),
      };
      return BulkGenerationStore.of(store);
    })
  );
}
