import { and, asc, eq, gt, isNotNull, isNull, lte, or, sql } from 'drizzle-orm';
import { Effect } from 'effect';
import type { Creator } from '../../capabilities/creation/index.js';
import {
  DeletionFailure,
  type DeletionStorePort,
  type Removal,
} from '../../capabilities/deletion/index.js';
import {
  contributorErasures,
  sourceIntents,
  wallpaperIntents,
  workflowOutbox,
  workflowQuarantine,
} from '../../db/schema.js';
import { decide, type Query, type Transaction } from './database.js';
import { assetDeletionMessage, wallpaperDeletedMessage } from './messages.js';

/** Creations share the lock, and an erasure excludes them while it installs the fence and removes
 * Wallpapers. Take it before any Wallpaper. */
export async function lockContributor(
  tx: Transaction,
  contributor: Creator,
  mode: 'share' | 'exclusive'
) {
  const key = JSON.stringify(['contributor', contributor.namespace, contributor.subject]);
  await tx.execute(
    mode === 'share'
      ? sql`SELECT pg_advisory_xact_lock_shared(hashtextextended(${key}, 0))`
      : sql`SELECT pg_advisory_xact_lock(hashtextextended(${key}, 0))`
  );
}

/** Read it after lockContributor, in a separate statement, to see a fence that just committed. */
export async function contributorErased(tx: Transaction, contributor: Creator) {
  const [fence] = await tx
    .select({ commandId: contributorErasures.commandId })
    .from(contributorErasures)
    .where(
      and(
        eq(contributorErasures.ownerNamespace, contributor.namespace),
        eq(contributorErasures.contributorId, contributor.subject),
        or(isNull(contributorErasures.expiresAt), gt(contributorErasures.expiresAt, new Date()))
      )
    )
    .limit(1);
  return fence !== undefined;
}

/** The unsent messages go too: creation and publication name the contributor. A sender that
 * already claimed one can still send it, and settling the missing row does nothing. */
async function applyRemoval(
  tx: Transaction,
  { wallpaper, assetDeletion, announcement, trace }: Removal
) {
  await tx.delete(sourceIntents).where(eq(sourceIntents.wallpaperId, wallpaper.id));
  await tx.delete(workflowOutbox).where(eq(workflowOutbox.wallpaperId, wallpaper.id));
  // Only a retained Source confirmation has its Asset ID here. A retained creation result stays:
  // recovering it is what deletes the late Asset.
  if (wallpaper.assetId)
    await tx.delete(workflowQuarantine).where(eq(workflowQuarantine.assetId, wallpaper.assetId));
  await tx
    .update(wallpaperIntents)
    .set({ contributorId: null, key: null, assetId: wallpaper.assetId, state: wallpaper })
    .where(eq(wallpaperIntents.id, wallpaper.id));
  const messages = [
    ...(assetDeletion ? [assetDeletionMessage(assetDeletion, trace)] : []),
    ...(announcement ? [wallpaperDeletedMessage(announcement, wallpaper.deletedAt, trace)] : []),
  ];
  if (messages.length) await tx.insert(workflowOutbox).values(messages);
}

export function deletionStore(query: Query): DeletionStorePort {
  const run = <A>(operation: string, work: (tx: Transaction) => Promise<A>) =>
    query(operation, (db) => db.transaction(work)).pipe(
      Effect.mapError(({ cause }) => new DeletionFailure({ operation, cause }))
    );
  return {
    remove: (wallpaperId, remove) =>
      run('remove-wallpaper', async (tx) => {
        const [row] = await tx
          .select({ state: wallpaperIntents.state })
          .from(wallpaperIntents)
          .where(eq(wallpaperIntents.id, wallpaperId))
          .for('update');
        const wallpaper = row?.state;
        if (!wallpaper) return 'unavailable';
        if (wallpaper.state === 'deleted') return 'already-deleted';
        await applyRemoval(
          tx,
          decide(() => remove(wallpaper))
        );
        return 'deleted';
      }),
    fence: (contributor, { commandId, occurrence }) =>
      run('fence-contributor', async (tx) => {
        await lockContributor(tx, contributor, 'exclusive');
        await tx
          .insert(contributorErasures)
          .values({
            commandId,
            ownerNamespace: contributor.namespace,
            contributorId: contributor.subject,
            occurrence,
          })
          .onConflictDoNothing();
        const [recorded] = await tx
          .select()
          .from(contributorErasures)
          .where(eq(contributorErasures.commandId, commandId));
        return recorded?.ownerNamespace === contributor.namespace &&
          recorded.contributorId === contributor.subject
          ? 'fenced'
          : 'conflict';
      }),
    removeNext: (commandId, remove, limit) =>
      run('remove-contributor-wallpapers', async (tx) => {
        const [erasure] = await tx
          .select()
          .from(contributorErasures)
          .where(eq(contributorErasures.commandId, commandId));
        if (!erasure || erasure.completedAt) return 0;
        // Another command for the same contributor must not hide Wallpapers it hasn't committed.
        await lockContributor(
          tx,
          { namespace: erasure.ownerNamespace, subject: erasure.contributorId },
          'exclusive'
        );
        const rows = await tx
          .select({ state: wallpaperIntents.state })
          .from(wallpaperIntents)
          .where(
            and(
              eq(wallpaperIntents.ownerNamespace, erasure.ownerNamespace),
              eq(wallpaperIntents.contributorId, erasure.contributorId)
            )
          )
          .orderBy(asc(wallpaperIntents.id))
          .limit(limit)
          .for('update');
        let removed = 0;
        for (const { state } of rows) {
          if (state.state === 'deleted') continue;
          await applyRemoval(
            tx,
            decide(() => remove(state))
          );
          removed++;
        }
        await tx
          .update(contributorErasures)
          .set({ deletedWallpapers: sql`${contributorErasures.deletedWallpapers} + ${removed}` })
          .where(eq(contributorErasures.commandId, commandId));
        return removed;
      }),
    complete: (commandId, completedAt, expiresAt) =>
      run('complete-erasure', async (tx) => {
        await tx
          .update(contributorErasures)
          .set({ completedAt, expiresAt })
          .where(
            and(eq(contributorErasures.commandId, commandId), isNull(contributorErasures.expiresAt))
          );
        await tx
          .update(contributorErasures)
          .set({ resultDueAt: completedAt })
          .where(eq(contributorErasures.commandId, commandId));
      }),
    claimResult: (now, leasedUntil) =>
      run('claim-erasure-result', async (tx) => {
        const [due] = await tx
          .select()
          .from(contributorErasures)
          .where(
            and(
              isNotNull(contributorErasures.completedAt),
              lte(contributorErasures.resultDueAt, now)
            )
          )
          .orderBy(asc(contributorErasures.resultDueAt))
          .limit(1)
          .for('update', { skipLocked: true });
        if (!due?.completedAt) return null;
        const { commandId, deletedWallpapers, completedAt, occurrence } = due;
        await tx
          .update(contributorErasures)
          .set({ resultDueAt: leasedUntil })
          .where(eq(contributorErasures.commandId, commandId));
        return { commandId, deletedWallpapers, completedAt, occurrence, leasedUntil };
      }),
    resultSent: ({ commandId, leasedUntil }) =>
      run('confirm-erasure-result', async (tx) => {
        await tx
          .update(contributorErasures)
          .set({ resultDueAt: null })
          .where(
            and(
              eq(contributorErasures.commandId, commandId),
              eq(contributorErasures.resultDueAt, leasedUntil)
            )
          );
      }),
    deletedAssets: () =>
      run('list-deleted-assets', async (tx) => {
        const rows = await tx
          .select({ assetId: wallpaperIntents.assetId })
          .from(wallpaperIntents)
          .where(
            and(
              sql`${wallpaperIntents.state}->>'state' = 'deleted'`,
              isNotNull(wallpaperIntents.assetId)
            )
          );
        return rows.flatMap(({ assetId }) => assetId ?? []);
      }),
    removeExpired: (now) =>
      run('remove-expired-erasures', async (tx) => {
        await tx
          .delete(contributorErasures)
          .where(
            and(lte(contributorErasures.expiresAt, now), isNull(contributorErasures.resultDueAt))
          );
      }),
  };
}
