import { and, asc, eq, inArray, sql } from 'drizzle-orm';
import type { drizzle } from 'drizzle-orm/node-postgres';
import { Data } from 'effect';
import type { CleanupWork } from '../../capabilities/cleanup/index.js';
import {
  materializationWrites,
  materializedRenditions,
  ownedAssets,
  sourceCleanup,
} from '../../db/schema.js';

class CleanupClaimLostError extends Data.TaggedError('CleanupClaimLostError')<{
  readonly message: string;
}> {}

type Database = ReturnType<typeof drizzle>;

export const claimedBy = (work: CleanupWork) =>
  and(
    eq(sourceCleanup.id, work.id),
    eq(sourceCleanup.leaseId, work.leaseId),
    eq(sourceCleanup.status, 'reclaiming')
  );

const derivedFrom = (work: CleanupWork) =>
  work.target.kind === 'source'
    ? and(
        eq(materializedRenditions.assetId, work.target.assetId),
        eq(materializedRenditions.sourceId, work.target.sourceId)
      )
    : sql`false`;

const writtenFor = (work: CleanupWork) =>
  work.target.kind === 'source'
    ? and(
        eq(materializationWrites.assetId, work.target.assetId),
        eq(materializationWrites.sourceId, work.target.sourceId)
      )
    : sql`false`;

export async function listMaterialized(db: Database, work: CleanupWork, limit: number) {
  const [held] = await db
    .select({ id: sourceCleanup.id })
    .from(sourceCleanup)
    .where(claimedBy(work));
  if (!held) throw new CleanupClaimLostError({ message: 'Cleanup claim lost' });
  const bound = Math.max(1, Math.min(100, Math.floor(limit)));
  const recorded = await db
    .select({ id: materializedRenditions.id })
    .from(materializedRenditions)
    .where(derivedFrom(work))
    .orderBy(asc(materializedRenditions.id))
    .limit(bound);
  const unrecorded = await db
    .select({ id: materializationWrites.materializedId })
    .from(materializationWrites)
    .where(writtenFor(work))
    .orderBy(asc(materializationWrites.materializedId))
    .limit(bound);
  return [...new Set([...recorded, ...unrecorded].map((row) => row.id))].sort().slice(0, bound);
}

export function forgetMaterialized(
  db: Database,
  work: CleanupWork,
  materializedIds: readonly string[],
  renewedUntil: Date
) {
  return db.transaction(async (tx) => {
    await tx.select().from(ownedAssets).where(eq(ownedAssets.id, work.assetId)).for('update');
    const renewed = await tx
      .update(sourceCleanup)
      .set({ availableAt: renewedUntil })
      .where(claimedBy(work))
      .returning({ id: sourceCleanup.id });
    if (!renewed[0]) throw new CleanupClaimLostError({ message: 'Cleanup claim lost' });
    if (materializedIds.length === 0) return;
    await tx
      .delete(materializedRenditions)
      .where(and(derivedFrom(work), inArray(materializedRenditions.id, [...materializedIds])));
    await tx
      .delete(materializationWrites)
      .where(
        and(writtenFor(work), inArray(materializationWrites.materializedId, [...materializedIds]))
      );
  });
}
