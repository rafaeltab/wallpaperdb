import { and, eq, gt, inArray, isNotNull, isNull, ne, sql } from 'drizzle-orm';
import type { drizzle } from 'drizzle-orm/node-postgres';
import { Data } from 'effect';
import type { Acceptance, CommandResult, Owner } from '../../capabilities/lifecycle/index.js';
import {
  assetCommands,
  assetDeletions,
  assetSourceState,
  erasedOwners,
  immutableSources,
  ownedAssets,
  sourceCandidates,
  sourceCleanup,
} from '../../db/schema.js';
import { announceDeletions } from '../announcement-rows/index.js';

export class LifecyclePersistenceError extends Data.TaggedError('LifecyclePersistenceError')<{
  readonly message: string;
}> {}

export type Transaction = Parameters<Parameters<ReturnType<typeof drizzle>['transaction']>[0]>[0];

export async function deleteAsset(
  tx: Transaction,
  input: Acceptance,
  decision: Extract<Acceptance['decision'], { kind: 'delete' }>,
  now: Date
): Promise<CommandResult> {
  const [asset] = await tx
    .select()
    .from(ownedAssets)
    .where(eq(ownedAssets.id, decision.assetId))
    .for('update');
  if (!asset || asset.applicationId !== input.applicationId)
    return {
      ...input.correlation,
      outcome: 'rejected',
      assetId: null,
      reason: 'unavailable-asset',
    };
  if (asset.deletedAt !== null)
    return { ...input.correlation, outcome: 'already-deleted', assetId: asset.id };

  const retentionMs = decision.evidenceRetentionMsByType[asset.assetType];
  if (!Number.isSafeInteger(retentionMs) || retentionMs === undefined || retentionMs < 0)
    throw new LifecyclePersistenceError({ message: 'Missing Asset deletion retention policy' });
  await persistDeletions(tx, {
    assetIds: [asset.id],
    ownerSubject: asset.ownerSubject,
    deletedAt: now,
    evidenceExpiresAt: new Date(now.getTime() + retentionMs),
    context: input.context,
    announcedContext: input.context,
  });
  return { ...input.correlation, outcome: 'deleted', assetId: asset.id };
}

/** Creation shares this lock and erasure takes it alone, so no creation commits behind an erasure. */
export async function lockOwner(tx: Transaction, owner: Owner, mode: 'shared' | 'exclusive') {
  const key = sql`hashtextextended(${JSON.stringify([owner.namespace, owner.subject])}, 1)`;
  await tx.execute(
    mode === 'shared'
      ? sql`SELECT pg_advisory_xact_lock_shared(${key})`
      : sql`SELECT pg_advisory_xact_lock(${key})`
  );
}

const fenceOf = (owner: Owner) =>
  and(
    eq(erasedOwners.ownerNamespace, owner.namespace),
    eq(erasedOwners.ownerSubject, owner.subject)
  );

/** Requires the owner lock. */
export async function isErased(tx: Transaction, owner: Owner, now: Date) {
  const fences = await tx
    .select({ commandId: erasedOwners.commandId })
    .from(erasedOwners)
    .where(and(fenceOf(owner), gt(erasedOwners.expiresAt, now)));
  return fences.length > 0;
}

/** Whether a repeated command names another Owner than the one it erased, as far as still known. */
export async function erasedAnother(tx: Transaction, input: Acceptance) {
  if (input.decision.kind !== 'erase-owner') return false;
  const [fence] = await tx
    .select()
    .from(erasedOwners)
    .where(
      and(
        eq(erasedOwners.applicationId, input.applicationId),
        eq(erasedOwners.commandId, input.correlation.commandId)
      )
    );
  const { owner } = input.decision;
  return (
    fence !== undefined &&
    (fence.ownerNamespace !== owner.namespace || fence.ownerSubject !== owner.subject)
  );
}

export async function eraseOwner(
  tx: Transaction,
  input: Acceptance,
  { owner, fencedUntil }: Extract<Acceptance['decision'], { kind: 'erase-owner' }>,
  now: Date
): Promise<CommandResult> {
  await lockOwner(tx, owner, 'exclusive');
  const fence = {
    applicationId: input.applicationId,
    commandId: input.correlation.commandId,
    expiresAt: fencedUntil,
  };
  await tx
    .insert(erasedOwners)
    .values({ ownerNamespace: owner.namespace, ownerSubject: owner.subject, ...fence })
    .onConflictDoUpdate({
      target: [erasedOwners.ownerNamespace, erasedOwners.ownerSubject],
      set: { ...fence, expiresAt: sql`greatest(${erasedOwners.expiresAt}, ${fencedUntil})` },
    });
  const live = await tx
    .select({ id: ownedAssets.id })
    .from(ownedAssets)
    .where(
      and(
        eq(ownedAssets.ownerNamespace, owner.namespace),
        eq(ownedAssets.ownerSubject, owner.subject),
        isNull(ownedAssets.deletedAt)
      )
    )
    .orderBy(ownedAssets.id)
    .for('update');
  if (live.length)
    await persistDeletions(tx, {
      assetIds: live.map(({ id }) => id),
      ownerSubject: owner.subject,
      deletedAt: now,
      evidenceExpiresAt: now,
      context: input.context,
      // Anyone who reads announcements could otherwise tell which Assets one erasure ended.
      announcedContext: undefined,
    });
  await reclaimAtOnce(tx, owner, now);
  return {
    ...input.correlation,
    outcome: 'owner-erased',
    assetId: null,
    deletedAssets: live.length,
  };
}

/** Covers the Assets just deleted and those deleted earlier, whose cleanup still names the owner.
 * Quarantined cleanup becomes due too, but waits for an operator to recover it. */
async function reclaimAtOnce(tx: Transaction, owner: Owner, now: Date) {
  const retained = tx
    .select({ id: sourceCleanup.assetId })
    .from(sourceCleanup)
    .where(eq(sourceCleanup.ownerSubject, owner.subject));
  // Every other writer locks the Asset before its cleanup.
  const assets = await tx
    .select({ id: ownedAssets.id })
    .from(ownedAssets)
    .where(and(eq(ownedAssets.ownerNamespace, owner.namespace), inArray(ownedAssets.id, retained)))
    .orderBy(ownedAssets.id)
    .for('update');
  await tx
    .update(sourceCleanup)
    .set({ dueAt: sql`least(${sourceCleanup.dueAt}, ${now})` })
    .where(
      and(
        sql`${sourceCleanup.assetId} = ANY(${sql.param(assets.map(({ id }) => id))}::text[])`,
        eq(sourceCleanup.ownerSubject, owner.subject)
      )
    );
}

/** Ends live Assets of one owner, whose rows the caller has locked. Every deletion goes through
 * here, so every one also forgets the owner and announces its terminal snapshot. It works on whole
 * sets, so an owner with tens of thousands of Assets still fits the store's deadline. */
async function persistDeletions(
  tx: Transaction,
  {
    assetIds,
    ownerSubject,
    deletedAt,
    evidenceExpiresAt,
    context,
    announcedContext,
  }: {
    readonly assetIds: readonly string[];
    readonly ownerSubject: string | null;
    readonly deletedAt: Date;
    readonly evidenceExpiresAt: Date;
    readonly context: Acceptance['context'];
    /** What the announcements name as their cause. */
    readonly announcedContext: Acceptance['context'] | undefined;
  }
) {
  // One array parameter, because PostgreSQL limits how many parameters a statement can have.
  const ids = sql`(${sql.param(assetIds)}::text[])`;
  await tx
    .update(ownedAssets)
    .set({ deletedAt, ownerSubject: null })
    .where(sql`${ownedAssets.id} = ANY${ids}`);
  await tx
    .update(assetCommands)
    .set({ ownerSubject: null })
    .where(
      and(
        sql`${assetCommands.result}->>'assetId' = ANY${ids}`,
        isNotNull(assetCommands.ownerSubject)
      )
    );
  await tx
    .update(sourceCandidates)
    .set({
      terminal: true,
      candidate: sql`jsonb_set(jsonb_set(${sourceCandidates.candidate}, '{status}', '"cancelled"'), '{reason}', '"asset-deleted"')`,
    })
    .where(and(sql`${sourceCandidates.assetId} = ANY${ids}`, eq(sourceCandidates.terminal, false)));
  await tx
    .update(sourceCleanup)
    .set({ dueAt: deletedAt, context })
    .where(
      and(
        sql`${sourceCleanup.assetId} = ANY${ids}`,
        eq(sourceCleanup.status, 'pending'),
        sql`(${sourceCleanup.id} LIKE 'candidate:%' OR EXISTS (
          SELECT 1 FROM ${sourceCandidates} c WHERE c.asset_id = ${sourceCleanup.assetId}
          AND 'source:' || c.source_id = ${sourceCleanup.id}
          AND c.candidate->>'reason' = 'asset-deleted'
        ))`
      )
    );
  const next = (revision: 'sourceSetRevision' | 'deliveryRevision') =>
    sql`((${assetSourceState.state}->>${sql.raw(`'${revision}'`)})::numeric + 1)::text`;
  await tx
    .update(assetSourceState)
    .set({
      state: sql`jsonb_set(${assetSourceState.state}, '{asset,owner,subject}', 'null') || jsonb_build_object(
        'sources', '[]'::jsonb,
        'defaultSourceId', NULL,
        'nonterminalCandidateCount', 0,
        'sourceSetRevision', ${next('sourceSetRevision')},
        'deliveryRevision', ${next('deliveryRevision')}
      )`,
    })
    .where(sql`${assetSourceState.assetId} = ANY${ids}`);
  const retired = await tx
    .update(immutableSources)
    .set({ evidenceExpiresAt })
    .where(
      and(sql`${immutableSources.assetId} = ANY${ids}`, isNull(immutableSources.evidenceExpiresAt))
    )
    .returning({ id: immutableSources.id });
  await tx.execute(sql`
    INSERT INTO ${sourceCleanup} (id, context, asset_id, application_id, target, due_at)
    SELECT 'source:' || source.id, ${JSON.stringify(context)}::jsonb, asset.id, asset.application_id,
      jsonb_build_object('kind', 'source', 'assetId', asset.id, 'sourceId', source.id),
      ${evidenceExpiresAt}::timestamptz
    FROM ${immutableSources} source JOIN ${ownedAssets} asset ON asset.id = source.asset_id
    WHERE source.id = ANY(${sql.param(retired.map(({ id }) => id))}::text[])
    ON CONFLICT (id) DO UPDATE SET due_at = excluded.due_at, context = excluded.context`);
  // An owner's erasure finds the bytes still to reclaim through these rows alone.
  await tx
    .update(sourceCleanup)
    .set({ ownerSubject })
    .where(and(sql`${sourceCleanup.assetId} = ANY${ids}`, ne(sourceCleanup.status, 'completed')));
  await tx.execute(sql`
    INSERT INTO ${assetDeletions}
      (asset_id, deleted_at, source_set_revision, delivery_revision, evidence_expires_at)
    SELECT asset.id, ${deletedAt}::timestamptz, coalesce(source.state->>'sourceSetRevision', '1'),
      coalesce(source.state->>'deliveryRevision', '1'), ${evidenceExpiresAt}::timestamptz
    FROM ${ownedAssets} asset LEFT JOIN ${assetSourceState} source ON source.asset_id = asset.id
    WHERE asset.id = ANY${ids}`);
  await announceDeletions(tx, assetIds, announcedContext);
}
