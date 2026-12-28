import { withPostgresClient } from '@wallpaperdb/connections/postgres';
import { databaseFailure } from '@wallpaperdb/telemetry';
import { randomUUID } from 'node:crypto';
import { and, count, eq, inArray, isNull, lte, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import { Clock, Effect, Layer } from 'effect';
import {
  decideFile,
  type FileIdentity,
  type FileOutcome,
  ReconciliationFailure,
  ReconciliationStore,
} from '../../capabilities/reconciliation/index.js';
import {
  assetSourceState,
  materializationWrites,
  materializedRenditions,
  ownedAssets,
  sourceCandidates,
  sourceCleanup,
} from '../../db/schema.js';
import { databasePool } from '../database/index.js';

type Database = ReturnType<typeof drizzle>;
type Transaction = Parameters<Parameters<Database['transaction']>[0]>[0];

const idsOf = <Kind extends FileIdentity['kind']>(
  files: readonly FileIdentity[],
  kind: Kind,
  id: (file: Extract<FileIdentity, { kind: Kind }>) => string
) =>
  files.filter((file): file is Extract<FileIdentity, { kind: Kind }> => file.kind === kind).map(id);

/** The Source that a stored rendition was made from, for as long as Asset remembers the rendition. */
async function renditionSources(tx: Transaction, files: readonly FileIdentity[]) {
  const ids = idsOf(files, 'materialized', ({ materializedId }) => materializedId);
  const rows = [
    ...(await tx
      .select({
        assetId: materializedRenditions.assetId,
        id: materializedRenditions.id,
        sourceId: materializedRenditions.sourceId,
      })
      .from(materializedRenditions)
      .where(inArray(materializedRenditions.id, ids))),
    ...(await tx
      .select({
        assetId: materializationWrites.assetId,
        id: materializationWrites.materializedId,
        sourceId: materializationWrites.sourceId,
      })
      .from(materializationWrites)
      .where(inArray(materializationWrites.materializedId, ids))),
  ];
  return new Map(rows.map(({ assetId, id, sourceId }) => [`${assetId}/${id}`, sourceId]));
}

async function lockAssets(tx: Transaction, assetIds: readonly string[]) {
  const rows = await tx
    .select({ id: ownedAssets.id, deletedAt: ownedAssets.deletedAt })
    .from(ownedAssets)
    .where(inArray(ownedAssets.id, [...assetIds]))
    .orderBy(ownedAssets.id)
    .for('update');
  return new Map(rows.map(({ id, deletedAt }) => [id, deletedAt ? 'deleted' : 'live'] as const));
}

async function activeSources(tx: Transaction, assetIds: readonly string[]) {
  const rows = await tx
    .select({
      ids: sql<
        string[]
      >`jsonb_path_query_array(${assetSourceState.state}, '$.sources[*].sourceId')`,
    })
    .from(assetSourceState)
    .where(inArray(assetSourceState.assetId, [...assetIds]));
  return new Set(rows.flatMap(({ ids }) => ids));
}

async function settle(
  tx: Transaction,
  files: readonly FileIdentity[],
  now: Date
): Promise<FileOutcome[]> {
  const candidateIds = idsOf(files, 'candidate', ({ candidateId }) => candidateId);
  const owners = await tx
    .select({ id: sourceCleanup.id, assetId: sourceCleanup.assetId })
    .from(sourceCleanup)
    .where(
      inArray(
        sourceCleanup.id,
        candidateIds.map((id) => `candidate:${id}`)
      )
    );
  const uploads = await tx
    .select({ id: sourceCandidates.candidateId, assetId: sourceCandidates.assetId })
    .from(sourceCandidates)
    .where(inArray(sourceCandidates.candidateId, candidateIds));
  const candidateAssets = new Map([
    ...owners.map(({ id, assetId }) => [id, assetId] as const),
    ...uploads.map(({ id, assetId }) => [`candidate:${id}`, assetId] as const),
  ]);
  const assetIds = [
    ...new Set([
      ...candidateAssets.values(),
      ...files.flatMap((file) => (file.kind === 'candidate' ? [] : [file.assetId])),
    ]),
  ];
  const assets = await lockAssets(tx, assetIds);

  // Everything below is read under the Asset locks, which every change of Sources and candidates takes.
  // Renditions can change meanwhile, but each has its row before its bytes, and nothing removes a
  // live Asset's file without a row.
  const renditions = await renditionSources(tx, files);
  const active = await activeSources(tx, assetIds);
  const uploading = new Set(
    (
      await tx
        .select({ id: sourceCandidates.candidateId })
        .from(sourceCandidates)
        .where(
          and(
            inArray(sourceCandidates.candidateId, candidateIds),
            eq(sourceCandidates.terminal, false)
          )
        )
    ).map(({ id }) => id)
  );
  const subjects = files.map((file) => {
    if (file.kind === 'candidate') {
      const cleanupId = `candidate:${file.candidateId}`;
      return {
        assetId: candidateAssets.get(cleanupId),
        cleanupId,
        inUse: uploading.has(file.candidateId),
      };
    }
    const sourceId =
      file.kind === 'source'
        ? file.sourceId
        : renditions.get(`${file.assetId}/${file.materializedId}`);
    return {
      assetId: file.assetId,
      cleanupId: sourceId === undefined ? null : `source:${sourceId}`,
      inUse: sourceId !== undefined && active.has(sourceId),
    };
  });
  const rows = await tx
    .select({
      id: sourceCleanup.id,
      assetId: sourceCleanup.assetId,
      status: sourceCleanup.status,
    })
    .from(sourceCleanup)
    .where(
      inArray(
        sourceCleanup.id,
        subjects.flatMap(({ cleanupId }) => cleanupId ?? [])
      )
    );
  const cleanups = new Map(rows.map((row) => [`${row.assetId}/${row.id}`, row.status]));

  const queued = new Set<string>();
  const outcomes = subjects.map(({ assetId, cleanupId, inUse }): FileOutcome => {
    const status = cleanups.get(`${assetId}/${cleanupId}`);
    const decision = decideFile({
      asset: (assetId !== undefined && assets.get(assetId)) || 'missing',
      inUse,
      cleanup: status === undefined ? 'none' : status === 'completed' ? 'completed' : 'open',
    });
    if (decision !== 'reclaim') return decision;
    if (status === undefined || cleanupId === null) return 'unfenced';
    queued.add(cleanupId);
    return 'queued';
  });
  // The claim checks again that no Asset uses the file, and then fences it like any other.
  await tx
    .update(sourceCleanup)
    .set({
      status: 'pending',
      attempts: 0,
      leaseId: null,
      dueAt: now,
      availableAt: now,
      notifiedAt: null,
      notificationId: randomUUID(),
    })
    .where(and(inArray(sourceCleanup.id, [...queued]), eq(sourceCleanup.status, 'completed')));
  return outcomes;
}

export function reconciliationPostgresLayer(options: { readonly databaseUrl: string }) {
  return Layer.effect(
    ReconciliationStore,
    Effect.gen(function* () {
      const pool = yield* databasePool(options.databaseUrl, 'asset.reconciliation', { max: 1 });
      const run = <A>(operation: string, work: (db: Database, now: Date) => Promise<A>) =>
        Clock.currentTimeMillis.pipe(
          Effect.flatMap((now) =>
            Effect.tryPromise({
              try: () => withPostgresClient(pool, (client) => work(drizzle(client), new Date(now))),
              catch: (cause) =>
                new ReconciliationFailure({ operation, cause: databaseFailure(cause) }),
            })
          ),
          Effect.tapError((error) =>
            Effect.logError('Reconciliation persistence failed', {
              operation,
              cause: error.cause,
            })
          ),
          Effect.withSpan(`asset.reconciliation.database.${operation}`)
        );
      return {
        settle: (files) =>
          run('settle', (db, now) => db.transaction((tx) => settle(tx, files, now))),
        live: (assetIds) =>
          run('live', async (db) => {
            const rows = await db
              .select({ id: ownedAssets.id })
              .from(ownedAssets)
              .where(
                and(
                  sql`${ownedAssets.id} = ANY(${sql.param(assetIds)}::text[])`,
                  isNull(ownedAssets.deletedAt)
                )
              );
            return new Set(rows.map(({ id }) => id));
          }),
        outstanding: () =>
          run('outstanding', async (db, now) => {
            const [due] = await db
              .select({ count: count() })
              .from(sourceCleanup)
              .where(
                and(
                  inArray(sourceCleanup.status, ['pending', 'reclaiming']),
                  lte(sourceCleanup.dueAt, now)
                )
              );
            const [quarantined] = await db
              .select({ count: count() })
              .from(sourceCleanup)
              .where(eq(sourceCleanup.status, 'quarantined'));
            return { due: due?.count ?? 0, quarantined: quarantined?.count ?? 0 };
          }),
      };
    })
  );
}
