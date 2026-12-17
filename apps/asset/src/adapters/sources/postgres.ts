import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { and, asc, desc, gt, lt, eq, inArray, isNull, lte, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import { Context, Data, Effect, Layer } from 'effect';
import { Pool } from 'pg';
import { logs, SeverityNumber } from '@opentelemetry/api-logs';
import { observeWorkflow } from '../telemetry/index.js';
import { sourceInspectionOfRow } from '../inspection-rows/index.js';
import {
  isMaterializedId,
  MaterializedRecords,
  SourceStore,
  SourceAcceptanceOutbox,
  SourceFailure,
  sourceCandidatePageSize,
  type MaterializedRecordsPort,
  type MaterializedRendition,
  type SourceState,
  type SourceStorePort,
  type SourcePublication,
  type SourceAcceptanceOutboxPort,
} from '../../capabilities/sources/index.js';
import {
  assetConfiguration,
  ownedAssets,
  assetSourceState,
  sourceCandidates,
  immutableSources,
  sourceAcceptanceOutbox,
  sourceCleanup,
  sourceReads,
  sourceInspections,
  materializedRenditions,
} from '../../db/schema.js';

class SourcePersistenceError extends Data.TaggedError('SourcePersistenceError')<{
  readonly message: string;
}> {}
interface Options {
  readonly databaseUrl: string;
  readonly maxAttempts: number;
  readonly retryDelayMs: number;
  readonly leaseMs: number;
}
class SourceDecisionDefect {
  constructor(readonly cause: unknown) {}
}
function decide<A>(change: () => A): A {
  try {
    return change();
  } catch (cause) {
    throw new SourceDecisionDefect(cause);
  }
}
type SourceTransaction = Parameters<Parameters<ReturnType<typeof drizzle>['transaction']>[0]>[0];
type SourceSelection = Parameters<SourceStorePort['transact']>[3];
type SourceChange = ReturnType<Parameters<SourceStorePort['transact']>[2]>;

interface CleanupIdentity {
  assetId: string;
  applicationId: string;
}

async function resolveCandidateCursor(
  tx: SourceTransaction,
  base: ReturnType<typeof eq>,
  cursor: string | undefined
) {
  if (cursor === undefined) return { valid: true };
  if (new TextEncoder().encode(cursor).length > 256) return { valid: false };
  const match = /^(0|[1-9][0-9]*):(.+)$/.exec(cursor);
  if (!match) return { valid: false };
  const position = Number(match[1]);
  if (!Number.isSafeInteger(position)) return { valid: false };
  const [anchor] = await tx
    .select({ position: sourceCandidates.position })
    .from(sourceCandidates)
    .where(
      and(base, eq(sourceCandidates.candidateId, match[2]), eq(sourceCandidates.position, position))
    );
  return { valid: !!anchor, before: anchor?.position };
}

function candidateSelectionKey(selection: SourceSelection) {
  if (selection?.candidateId !== undefined)
    return eq(sourceCandidates.candidateId, selection.candidateId);
  if (selection?.idempotencyKey !== undefined)
    return eq(sourceCandidates.idempotencyKey, selection.idempotencyKey ?? '');
  return undefined;
}

async function appendPendingCandidates(
  tx: SourceTransaction,
  base: ReturnType<typeof eq>,
  candidates: SourceState['candidates'],
  pendingAfter: string,
  pendingLimit: number | undefined
) {
  const pending = await tx
    .select()
    .from(sourceCandidates)
    .where(
      and(
        base,
        eq(sourceCandidates.terminal, false),
        gt(sourceCandidates.expiresAt, new Date(pendingAfter))
      )
    )
    .limit(Math.max(1, pendingLimit ?? 1));
  for (const row of pending)
    if (!candidates.some((c) => c.candidateId === row.candidateId)) candidates.push(row.candidate);
}

async function loadCandidateWindow(
  tx: SourceTransaction,
  initial: SourceState,
  assetId: string,
  selection: SourceSelection
) {
  const base = eq(sourceCandidates.assetId, assetId);
  const { valid, before } = await resolveCandidateCursor(tx, base, selection?.cursor);
  const key = candidateSelectionKey(selection);
  const keyed = key !== undefined;
  const selected = valid
    ? await tx
        .select()
        .from(sourceCandidates)
        .where(
          and(
            base,
            keyed ? key : before === undefined ? undefined : lt(sourceCandidates.position, before)
          )
        )
        .orderBy(desc(sourceCandidates.position))
        .limit(keyed ? 1 : sourceCandidatePageSize + 1)
    : [];
  initial.candidates = selected
    .slice(0, keyed ? 1 : sourceCandidatePageSize)
    .map((row) => row.candidate);
  if (selection?.pendingAfter !== undefined)
    await appendPendingCandidates(
      tx,
      base,
      initial.candidates,
      selection.pendingAfter,
      selection.pendingLimit
    );
  if (!keyed) {
    const last = selected[sourceCandidatePageSize - 1];
    initial.candidatePage = {
      valid,
      ...(selected.length > sourceCandidatePageSize && last
        ? { nextCursor: `${last.position}:${last.candidateId}` }
        : {}),
    };
  }
}

async function loadInspections(tx: SourceTransaction, initial: SourceState) {
  const rows =
    initial.sources.length === 0
      ? []
      : await tx
          .select()
          .from(sourceInspections)
          .where(
            inArray(
              sourceInspections.sourceId,
              initial.sources.map((source) => source.sourceId)
            )
          );
  initial.inspections = Object.fromEntries(
    initial.sources.map((source) => [
      source.sourceId,
      sourceInspectionOfRow(rows.find((row) => row.sourceId === source.sourceId)),
    ])
  );
}

const materializedOfRow = (
  row: typeof materializedRenditions.$inferSelect
): MaterializedRendition => ({
  materializedId: row.id,
  sourceId: row.sourceId,
  sourceDigest: row.sourceDigest,
  profileRevision: row.profileRevision,
  facts: row.facts,
});

const activeSource = (state: SourceState, sourceId: string, digest: string) =>
  state.sources.some((source) => source.sourceId === sourceId && source.facts.digest === digest);

/** Only stored renditions of current active Sources with their recorded digest are usable. */
async function loadMaterialized(tx: SourceTransaction, initial: SourceState) {
  const rows =
    initial.sources.length === 0
      ? []
      : await tx
          .select()
          .from(materializedRenditions)
          .where(
            and(
              eq(materializedRenditions.assetId, initial.asset.id),
              inArray(
                materializedRenditions.sourceId,
                initial.sources.map((source) => source.sourceId)
              )
            )
          )
          .orderBy(asc(materializedRenditions.id));
  initial.materialized = rows
    .map(materializedOfRow)
    .filter((item) => activeSource(initial, item.sourceId, item.sourceDigest));
}

async function hydrate(
  tx: SourceTransaction,
  initial: SourceState,
  assetId: string,
  selection: SourceSelection
) {
  await loadCandidateWindow(tx, initial, assetId, selection);
  if (selection?.includeInspections) await loadInspections(tx, initial);
  if (selection?.includeMaterialized) await loadMaterialized(tx, initial);
}

async function loadLockedSourceState(
  tx: SourceTransaction,
  assetId: string,
  revision: string | null,
  selection: SourceSelection
) {
  if (revision !== null) {
    const [active] = await tx
      .select()
      .from(assetConfiguration)
      .where(eq(assetConfiguration.id, 1))
      .for('share');
    if (active?.revision !== revision)
      throw new SourcePersistenceError({ message: 'Inactive Source policy' });
  }
  const [asset] = await tx
    .select()
    .from(ownedAssets)
    .where(eq(ownedAssets.id, assetId))
    .for('update');
  const [record] = await tx
    .select()
    .from(assetSourceState)
    .where(eq(assetSourceState.assetId, assetId));
  const initial: SourceState | null =
    asset && asset.deletedAt === null
      ? (record?.state ?? {
          asset: {
            id: asset.id,
            applicationId: asset.applicationId,
            assetType: asset.assetType,
            owner: { namespace: asset.ownerNamespace, subject: asset.ownerSubject },
          },
          sourceSetRevision: '0',
          deliveryRevision: '0',
          defaultSourceId: null,
          initialAnalysisSourceId: null,
          sources: [],
          candidates: [],
          nonterminalCandidateCount: 0,
        })
      : null;
  if (initial) await hydrate(tx, initial, assetId, selection);
  return { asset, initial };
}

async function persistConfirmation(
  tx: SourceTransaction,
  assetId: string,
  state: SourceChange['state'],
  confirmation: NonNullable<SourceChange['confirmation']>
) {
  if (
    !state ||
    confirmation.assetId !== assetId ||
    confirmation.applicationId !== state.asset.applicationId
  )
    throw new SourcePersistenceError({ message: 'Invalid Source confirmation' });
  await tx
    .insert(sourceAcceptanceOutbox)
    .values({ id: confirmation.id, confirmation })
    .onConflictDoNothing();
}

async function persistCandidateChanges(
  tx: SourceTransaction,
  state: SourceState,
  { assetId, applicationId }: CleanupIdentity,
  priorCandidates: ReadonlyMap<string, SourceState['candidates'][number]>,
  cleanupContext: SourceChange['cleanupContext']
) {
  for (const candidate of state.candidates) {
    const prior = priorCandidates.get(candidate.candidateId);
    if (isDeepStrictEqual(prior, candidate)) continue;
    const terminal = ['accepted', 'rejected', 'cancelled'].includes(candidate.status);
    await tx
      .insert(sourceCandidates)
      .values({
        assetId,
        candidateId: candidate.candidateId,
        idempotencyKey: candidate.idempotencyKey,
        sourceId: candidate.sourceId,
        expiresAt: new Date(candidate.expiresAt),
        terminal,
        candidate,
      })
      .onConflictDoUpdate({
        target: [sourceCandidates.assetId, sourceCandidates.candidateId],
        set: { candidate, terminal },
      });
    if (prior?.status === candidate.status) continue;
    const context = cleanupContext ?? candidate.context;
    const inputExpiry = Math.min(
      Date.parse(candidate.expiresAt),
      Date.parse(candidate.temporaryExpiresAt ?? candidate.expiresAt)
    );
    const inputDue = new Date(terminal ? Math.min(Date.now(), inputExpiry) : inputExpiry);
    await tx
      .insert(sourceCleanup)
      .values({
        id: `candidate:${candidate.candidateId}`,
        context,
        assetId,
        applicationId,
        target: { kind: 'candidate', candidateId: candidate.candidateId },
        dueAt: inputDue,
      })
      .onConflictDoUpdate({
        target: sourceCleanup.id,
        set: {
          dueAt: sql`least(${sourceCleanup.dueAt}, ${inputDue})`,
          ...(terminal ? { context } : {}),
        },
      });
    await scheduleSourceCleanup(
      tx,
      state,
      { assetId, applicationId },
      candidate,
      terminal,
      context
    );
  }
}

async function scheduleSourceCleanup(
  tx: SourceTransaction,
  state: SourceState,
  { assetId, applicationId }: CleanupIdentity,
  candidate: SourceState['candidates'][number],
  terminal: boolean,
  context: SourceChange['cleanupContext']
) {
  const sourceDue =
    candidate.status === 'accepted'
      ? null
      : new Date(
          terminal
            ? Math.min(Date.now(), Date.parse(candidate.orphanExpiresAt))
            : candidate.orphanExpiresAt
        );
  const sourceWork = tx.insert(sourceCleanup).values({
    id: `source:${candidate.sourceId}`,
    context,
    assetId,
    applicationId,
    target: { kind: 'source', assetId, sourceId: candidate.sourceId },
    dueAt: sourceDue,
  });
  if (state.sources.some((source) => source.sourceId === candidate.sourceId))
    await sourceWork.onConflictDoUpdate({
      target: sourceCleanup.id,
      set: { dueAt: null, context },
    });
  else if (candidate.status === 'accepted') await sourceWork.onConflictDoNothing();
  else
    await sourceWork.onConflictDoUpdate({
      target: sourceCleanup.id,
      set: {
        dueAt: sql`least(${sourceCleanup.dueAt}, ${sourceDue})`,
        ...(terminal ? { context } : {}),
      },
    });
}

async function ensureImmutableSources(
  tx: SourceTransaction,
  state: SourceState,
  { assetId, applicationId }: CleanupIdentity,
  context: SourceChange['cleanupContext']
) {
  for (const source of state.sources) {
    const [fence] = await tx
      .select({ status: sourceCleanup.status })
      .from(sourceCleanup)
      .where(eq(sourceCleanup.id, `source:${source.sourceId}`));
    if (fence && fence.status !== 'pending')
      throw new SourcePersistenceError({ message: 'Reclaimed Source cannot regain membership' });
    const [existing] = await tx
      .select()
      .from(immutableSources)
      .where(eq(immutableSources.id, source.sourceId));
    if (
      existing &&
      (existing.evidenceExpiresAt !== null ||
        existing.assetId !== assetId ||
        !isDeepStrictEqual(existing.facts, source.facts) ||
        existing.layout !== source.layout)
    )
      throw new SourcePersistenceError({ message: 'Immutable Source conflict' });
    if (!existing) {
      await tx.insert(immutableSources).values({
        id: source.sourceId,
        assetId,
        facts: source.facts,
        layout: source.layout,
      });
      // Supplementary Inspection becomes durable responsibility with membership.
      await tx
        .insert(sourceInspections)
        .values({ sourceId: source.sourceId, assetId, applicationId, context })
        .onConflictDoNothing();
    }
  }
}

async function persistRetirements(
  tx: SourceTransaction,
  state: SourceState,
  { assetId, applicationId }: CleanupIdentity,
  priorSources: readonly string[],
  changed: Pick<SourceChange, 'retirement' | 'retirements' | 'cleanupContext'>
) {
  for (const { sourceId, evidenceExpiresAt } of [
    ...(changed.retirement ? [changed.retirement] : []),
    ...(changed.retirements ?? []),
  ]) {
    if (
      !priorSources.includes(sourceId) ||
      state.sources.some((source) => source.sourceId === sourceId)
    )
      throw new SourcePersistenceError({ message: 'Invalid Source retirement' });
    const retired = await tx
      .update(immutableSources)
      .set({ evidenceExpiresAt: new Date(evidenceExpiresAt) })
      .where(
        and(
          eq(immutableSources.id, sourceId),
          eq(immutableSources.assetId, assetId),
          isNull(immutableSources.evidenceExpiresAt)
        )
      )
      .returning({ id: immutableSources.id });
    if (retired.length !== 1)
      throw new SourcePersistenceError({ message: 'Source already retired' });
    await tx
      .insert(sourceCleanup)
      .values({
        id: `source:${sourceId}`,
        context: changed.cleanupContext,
        assetId,
        applicationId,
        target: { kind: 'source', assetId, sourceId },
        dueAt: new Date(evidenceExpiresAt),
      })
      .onConflictDoUpdate({
        target: sourceCleanup.id,
        set: { dueAt: new Date(evidenceExpiresAt), context: changed.cleanupContext },
      });
  }
}

export function sourcePostgresLayer(options: Options) {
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
            logs.getLogger('asset.sources').emit({
              severityNumber: SeverityNumber.ERROR,
              body: 'Idle Source database connection failed',
              attributes: { 'error.type': cause.name, 'error.message': cause.message },
            })
          );
          return pool;
        }),
        (pool) => Effect.promise(() => pool.end())
      );
      const run = <A>(operation: string, work: (db: ReturnType<typeof drizzle>) => Promise<A>) =>
        Effect.tryPromise({
          try: async (signal) => {
            const client = await pool.connect();
            let released = false;
            let connectionFailure: Error | undefined;
            // pg also emits errors on borrowed clients, outside query rejection.
            const connectionError = (cause: Error) => {
              connectionFailure = cause;
            };
            client.on('error', connectionError);
            const deadline = AbortSignal.any([signal, AbortSignal.timeout(15000)]);
            const abort = () => {
              if (!released) {
                released = true;
                client.release(true);
              }
            };
            deadline.addEventListener('abort', abort, { once: true });
            try {
              if (deadline.aborted) {
                abort();
                throw new SourcePersistenceError({ message: 'Source operation cancelled' });
              }
              const result = await work(drizzle(client));
              if (connectionFailure) throw connectionFailure;
              return result;
            } finally {
              deadline.removeEventListener('abort', abort);
              if (!released) client.release(connectionFailure !== undefined);
              client.off('error', connectionError);
            }
          },
          catch: (cause) => new SourceFailure({ operation, cause }),
        }).pipe(
          Effect.catchTag('SourceFailure', (failure) =>
            failure.cause instanceof SourceDecisionDefect
              ? Effect.die(failure.cause.cause)
              : Effect.fail(failure)
          ),
          Effect.tapError((error) =>
            Effect.logError('Source persistence failed', { operation, cause: error.cause })
          ),
          Effect.withSpan(`asset.sources.database.${operation}`)
        );
      const store: SourceStorePort = {
        releaseRead: (id) =>
          run('release-read', async (db) => {
            await db.delete(sourceReads).where(eq(sourceReads.id, id));
          }),
        transact: (assetId, revision, change, selection) =>
          run('transact', (db) =>
            db.transaction(async (tx) => {
              const { asset, initial } = await loadLockedSourceState(
                tx,
                assetId,
                revision,
                selection
              );
              const priorSources = initial?.sources.map((source) => source.sourceId) ?? [];
              const priorCandidates = new Map(
                initial?.candidates.map((candidate) => [
                  candidate.candidateId,
                  structuredClone(candidate),
                ])
              );
              const changed = decide(() => {
                const changed = change(initial);
                if (changed.state && (!asset || asset.deletedAt !== null))
                  throw new SourcePersistenceError({
                    message: 'Unavailable Asset cannot accept Source state',
                  });
                const protection = changed.readProtection;
                if (
                  protection &&
                  !initial?.sources.some((source) => source.sourceId === protection.sourceId)
                )
                  throw new SourcePersistenceError({
                    message: 'Read protection requires active membership',
                  });
                return changed;
              });
              if (changed.readProtection) {
                const protection = changed.readProtection;
                await tx.insert(sourceReads).values({
                  id: protection.readId,
                  assetId,
                  sourceId: protection.sourceId,
                  expiresAt: new Date(protection.expiresAt),
                });
              }
              if (changed.state && asset) {
                const cleanupIdentity = { assetId, applicationId: asset.applicationId };
                await persistCandidateChanges(
                  tx,
                  changed.state,
                  cleanupIdentity,
                  priorCandidates,
                  changed.cleanupContext
                );
                await ensureImmutableSources(
                  tx,
                  changed.state,
                  cleanupIdentity,
                  changed.cleanupContext
                );
                await persistRetirements(tx, changed.state, cleanupIdentity, priorSources, changed);
                const {
                  candidatePage: _page,
                  inspections: _inspections,
                  materialized: _materialized,
                  ...aggregate
                } = changed.state;
                const state = { ...aggregate, candidates: [] };
                await tx.insert(assetSourceState).values({ assetId, state }).onConflictDoUpdate({
                  target: assetSourceState.assetId,
                  set: { state },
                });
              }
              if (changed.confirmation)
                await persistConfirmation(tx, assetId, changed.state, changed.confirmation);
              return changed.result;
            })
          ),
      };
      const match = (p: SourcePublication) =>
        and(
          eq(sourceAcceptanceOutbox.id, p.id),
          eq(sourceAcceptanceOutbox.leaseId, p.leaseId),
          eq(sourceAcceptanceOutbox.status, 'publishing')
        );
      const outbox: SourceAcceptanceOutboxPort = {
        claim: (limit) =>
          run('claim-confirmations', (db) =>
            db.transaction(async (tx) => {
              const now = new Date();
              await tx
                .update(sourceAcceptanceOutbox)
                .set({ status: 'quarantined' })
                .where(
                  and(
                    eq(sourceAcceptanceOutbox.status, 'publishing'),
                    lte(sourceAcceptanceOutbox.availableAt, now),
                    sql`${sourceAcceptanceOutbox.attempts} >= ${options.maxAttempts}`
                  )
                );
              const rows = await tx
                .select()
                .from(sourceAcceptanceOutbox)
                .where(
                  and(
                    inArray(sourceAcceptanceOutbox.status, ['pending', 'publishing']),
                    lte(sourceAcceptanceOutbox.availableAt, now),
                    sql`${sourceAcceptanceOutbox.attempts} < ${options.maxAttempts}`
                  )
                )
                .orderBy(asc(sourceAcceptanceOutbox.occurredAt))
                .limit(Math.max(1, Math.min(100, limit)))
                .for('update', { skipLocked: true });
              const result: SourcePublication[] = [];
              for (const row of rows) {
                const leaseId = randomUUID();
                await tx
                  .update(sourceAcceptanceOutbox)
                  .set({
                    status: 'publishing',
                    leaseId,
                    attempts: row.attempts + 1,
                    availableAt: new Date(Date.now() + options.leaseMs),
                  })
                  .where(eq(sourceAcceptanceOutbox.id, row.id));
                result.push({
                  id: row.id,
                  confirmation: row.confirmation,
                  leaseId,
                  attempts: row.attempts + 1,
                  occurredAt: row.occurredAt.toISOString(),
                });
              }
              return result;
            })
          ),
        published: (p) =>
          run('confirm-publication', async (db) => {
            await db
              .update(sourceAcceptanceOutbox)
              .set({ status: 'published', leaseId: null })
              .where(match(p));
          }),
        failed: (p) =>
          run('fail-publication', async (db) => {
            await db
              .update(sourceAcceptanceOutbox)
              .set({
                status: p.attempts >= options.maxAttempts ? 'quarantined' : 'pending',
                leaseId: null,
                availableAt: new Date(
                  Date.now() + Math.min(30000, options.retryDelayMs * 2 ** (p.attempts - 1))
                ),
              })
              .where(match(p));
          }),
        pendingAlerts: () =>
          run('pending-alerts', async (db) =>
            (
              await db
                .select()
                .from(sourceAcceptanceOutbox)
                .where(
                  and(
                    eq(sourceAcceptanceOutbox.status, 'quarantined'),
                    isNull(sourceAcceptanceOutbox.notifiedAt)
                  )
                )
                .limit(100)
            ).map((row) => ({ ...row.confirmation, quarantineId: row.quarantineId }))
          ),
        alerted: (alert) =>
          run('confirm-alert', async (db) => {
            await db
              .update(sourceAcceptanceOutbox)
              .set({ notifiedAt: new Date() })
              .where(
                and(
                  eq(sourceAcceptanceOutbox.id, alert.id),
                  eq(sourceAcceptanceOutbox.quarantineId, alert.quarantineId),
                  eq(sourceAcceptanceOutbox.status, 'quarantined')
                )
              );
          }),
        recover: (id) =>
          Effect.gen(function* () {
            const confirmation = yield* run('inspect-recovery', async (db) => {
              const [row] = await db
                .select()
                .from(sourceAcceptanceOutbox)
                .where(eq(sourceAcceptanceOutbox.id, id));
              return row?.confirmation;
            });
            if (!confirmation) return false;
            const recovered = yield* observeWorkflow(
              'asset.sources.recover-confirmation',
              confirmation.context,
              {
                'event.id': id,
                'event.source': 'https://wallpaperdb/asset',
                'event.type': 'asset.source.accepted',
                'event.causation_id': confirmation.context.occurrence.id,
                'asset.id': confirmation.assetId,
                'candidate.id': confirmation.candidateId,
                'application.id': confirmation.applicationId,
                ...(confirmation.context.correlationId
                  ? { 'event.correlation_id': confirmation.context.correlationId }
                  : {}),
              },
              run('recover', async (db) => {
                const rows = await db
                  .update(sourceAcceptanceOutbox)
                  .set({
                    status: 'pending',
                    attempts: 0,
                    availableAt: new Date(),
                    leaseId: null,
                    notifiedAt: null,
                    quarantineId: randomUUID(),
                  })
                  .where(
                    and(
                      eq(sourceAcceptanceOutbox.id, id),
                      eq(sourceAcceptanceOutbox.status, 'quarantined')
                    )
                  )
                  .returning({ id: sourceAcceptanceOutbox.id });
                return rows.length === 1 ? 'recovered' : 'unavailable';
              })
            );
            return recovered === 'recovered';
          }),
      };
      const records: MaterializedRecordsPort = {
        record: (assetId, rendition) =>
          run('record-materialized', (db) =>
            !isMaterializedId(rendition.materializedId)
              ? Promise.resolve('invalid' as const)
              : db.transaction(async (tx) => {
                  const { initial } = await loadLockedSourceState(tx, assetId, null, undefined);
                  if (
                    !initial ||
                    !activeSource(initial, rendition.sourceId, rendition.sourceDigest)
                  )
                    return 'unavailable' as const;
                  const inserted = await tx
                    .insert(materializedRenditions)
                    .values({
                      id: rendition.materializedId,
                      assetId,
                      sourceId: rendition.sourceId,
                      sourceDigest: rendition.sourceDigest,
                      profileRevision: rendition.profileRevision,
                      facts: rendition.facts,
                    })
                    .onConflictDoNothing()
                    .returning({ id: materializedRenditions.id });
                  if (inserted.length === 1) return 'recorded' as const;
                  const [prior] = await tx
                    .select()
                    .from(materializedRenditions)
                    .where(eq(materializedRenditions.id, rendition.materializedId));
                  return prior?.assetId === assetId &&
                    isDeepStrictEqual(materializedOfRow(prior), rendition)
                    ? ('replayed' as const)
                    : ('conflict' as const);
                })
          ),
      };
      return Context.make(SourceStore, store).pipe(
        Context.add(SourceAcceptanceOutbox, outbox),
        Context.add(MaterializedRecords, records)
      );
    })
  );
}
