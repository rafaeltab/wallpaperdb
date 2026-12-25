import {
  and,
  asc,
  count,
  desc,
  eq,
  inArray,
  isNotNull,
  isNull,
  lte,
  notExists,
  notInArray,
  sql,
} from 'drizzle-orm';
import { Effect, Layer } from 'effect';
import {
  ErasureFailure,
  ErasureStore,
  receiptTokenLimit,
} from '../../capabilities/erasure/index.js';
import {
  erasureCommands,
  erasureReceipts,
  erasureReceiptTokens,
  outboxEvents,
  profileErasures,
} from '../../db/schema.js';
import {
  addErasureCommands,
  announceDeletion,
  currentTrace,
  Database,
  type DatabaseTransaction,
  databaseDiagnostic,
  eraseProfile,
  erasureCommandId,
  lockProfileIdentity,
} from '../database/index.js';

const receiptOfErasure = eq(erasureReceipts.id, profileErasures.receiptId);

async function addToken(tx: DatabaseTransaction, receiptId: string, hash: string) {
  await tx.insert(erasureReceiptTokens).values({ hash, receiptId });
  const newest = tx
    .select({ hash: erasureReceiptTokens.hash })
    .from(erasureReceiptTokens)
    .where(eq(erasureReceiptTokens.receiptId, receiptId))
    .orderBy(desc(erasureReceiptTokens.sequence))
    .limit(receiptTokenLimit);
  await tx
    .delete(erasureReceiptTokens)
    .where(
      and(
        eq(erasureReceiptTokens.receiptId, receiptId),
        notInArray(erasureReceiptTokens.hash, newest)
      )
    );
}

/** Nothing is left to erase. The caller holds the lock on the fence. */
async function isSettled(tx: DatabaseTransaction, profileId: string): Promise<boolean> {
  const [open] = await tx
    .select({ id: erasureCommands.id })
    .from(erasureCommands)
    .where(eq(erasureCommands.profileId, profileId))
    .limit(1);
  if (open) return false;
  const [receipt] = await tx
    .select({ identityDeleted: erasureReceipts.identityDeleted })
    .from(erasureReceipts)
    .innerJoin(profileErasures, receiptOfErasure)
    .where(eq(profileErasures.profileId, profileId));
  return receipt?.identityDeleted === true;
}

export const erasureStoreLayer = Layer.effect(
  ErasureStore,
  Effect.gen(function* () {
    const database = yield* Database;
    const query = <A>(
      operation: string,
      run: (db: Parameters<Parameters<Database['run']>[0]>[0]) => Promise<A>
    ) =>
      Effect.tryPromise({
        try: (signal) => database.run(run, signal),
        catch: (cause) => new ErasureFailure({ operation, cause: databaseDiagnostic(cause) }),
      }).pipe(
        Effect.tapError((failure) =>
          Effect.logError('Erasure persistence failed', { operation, cause: failure.cause })
        ),
        Effect.withSpan(`erasure.store.${operation}`)
      );
    return ErasureStore.of({
      begin: (profileId, now, tokenHash) =>
        currentTrace.pipe(
          Effect.flatMap((metadata) =>
            query('begin', (db) =>
              db.transaction(async (tx) => {
                const receiptId = await eraseProfile(tx, profileId, now, metadata);
                if (tokenHash !== undefined) await addToken(tx, receiptId, tokenHash);
              })
            )
          )
        ),
      claimLedgerEntry: (now, leaseUntil) =>
        query('claim-ledger-entry', (db) =>
          db.transaction(async (tx) => {
            const [due] = await tx
              .select({
                profileId: profileErasures.profileId,
                startedAt: profileErasures.startedAt,
              })
              .from(profileErasures)
              .where(lte(profileErasures.ledgerDueAt, now))
              .orderBy(asc(profileErasures.ledgerDueAt))
              .limit(1)
              .for('update', { skipLocked: true });
            if (!due) return null;
            await tx
              .update(profileErasures)
              .set({ ledgerDueAt: leaseUntil })
              .where(eq(profileErasures.profileId, due.profileId));
            return { ...due, closing: await isSettled(tx, due.profileId) };
          })
        ),
      postponeLedgerEntry: (profileId, until) =>
        query('postpone-ledger-entry', async (db) => {
          await db
            .update(profileErasures)
            .set({ ledgerDueAt: until })
            .where(
              and(eq(profileErasures.profileId, profileId), isNotNull(profileErasures.ledgerDueAt))
            );
        }),
      ledgerEntryStored: ({ profileId, closing }, now, nextAt) =>
        query('ledger-entry-stored', (db) =>
          db.transaction(async (tx) => {
            const [fence] = await tx
              .select({ receiptId: profileErasures.receiptId })
              .from(profileErasures)
              .where(eq(profileErasures.profileId, profileId))
              .for('update');
            if (!fence) return;
            const settled = await isSettled(tx, profileId);
            const closed = closing && settled;
            await tx
              .update(profileErasures)
              .set({ recordedAt: now, ledgerDueAt: closed ? null : settled ? now : nextAt })
              .where(eq(profileErasures.profileId, profileId));
            if (closed)
              await tx
                .update(erasureReceipts)
                .set({ completedAt: now })
                .where(
                  and(eq(erasureReceipts.id, fence.receiptId), isNull(erasureReceipts.completedAt))
                );
          })
        ),
      replay: (entry, now, fenceUntil) =>
        currentTrace.pipe(
          Effect.flatMap((metadata) =>
            query('replay', (db) =>
              db.transaction(async (tx) => {
                const { profileId, startedAt } = entry;
                await lockProfileIdentity(tx, profileId);
                const [fence] = await tx
                  .select({ expiresAt: profileErasures.expiresAt })
                  .from(profileErasures)
                  .where(eq(profileErasures.profileId, profileId))
                  .for('update');
                if (fence) {
                  await tx
                    .update(erasureCommands)
                    .set({ nextAttemptAt: now })
                    .where(eq(erasureCommands.profileId, profileId));
                  await addErasureCommands(tx, profileId, now, metadata);
                } else await eraseProfile(tx, profileId, now, metadata);
                // Another service can be restored to a moment before this deletion.
                await announceDeletion(tx, profileId, now, metadata);
                await tx
                  .update(profileErasures)
                  .set({
                    startedAt,
                    recordedAt: now,
                    ledgerDueAt: now,
                    ...(fence?.expiresAt && fence.expiresAt < fenceUntil
                      ? { expiresAt: fenceUntil }
                      : {}),
                  })
                  .where(eq(profileErasures.profileId, profileId));
              })
            )
          )
        ),
      openCommands: (profileIds) =>
        query('open-commands', async (db) => {
          const [open] = await db
            .select({ count: count() })
            .from(erasureCommands)
            .where(inArray(erasureCommands.profileId, [...profileIds]));
          return open?.count ?? 0;
        }),
      claimIdentityDeletion: (now, leaseUntil) =>
        query('claim-identity-deletion', (db) =>
          db.transaction(async (tx) => {
            const [due] = await tx
              .select({ profileId: profileErasures.profileId, attempts: profileErasures.attempts })
              .from(profileErasures)
              .innerJoin(erasureReceipts, receiptOfErasure)
              .where(
                and(
                  eq(erasureReceipts.identityDeleted, false),
                  isNotNull(profileErasures.recordedAt),
                  lte(profileErasures.nextAttemptAt, now)
                )
              )
              .orderBy(asc(profileErasures.nextAttemptAt))
              .limit(1)
              .for('update', { of: profileErasures, skipLocked: true });
            if (!due) return null;
            await tx
              .update(profileErasures)
              .set({ attempts: due.attempts + 1, nextAttemptAt: leaseUntil })
              .where(eq(profileErasures.profileId, due.profileId));
            return due;
          })
        ),
      retryIdentityDeletion: (profileId, at) =>
        query('retry-identity-deletion', async (db) => {
          await db
            .update(profileErasures)
            .set({ nextAttemptAt: at })
            .where(eq(profileErasures.profileId, profileId));
        }),
      confirmIdentityDeletion: (profileId, now, expiresAt) =>
        currentTrace.pipe(
          Effect.flatMap((metadata) =>
            query('confirm-identity-deletion', (db) =>
              db.transaction(async (tx) => {
                const [fence] = await tx
                  .select({ receiptId: profileErasures.receiptId })
                  .from(profileErasures)
                  .where(eq(profileErasures.profileId, profileId))
                  .for('update');
                if (!fence) return;
                const confirmed = await tx
                  .update(erasureReceipts)
                  .set({ identityDeleted: true })
                  .where(
                    and(
                      eq(erasureReceipts.id, fence.receiptId),
                      eq(erasureReceipts.identityDeleted, false)
                    )
                  )
                  .returning({ id: erasureReceipts.id });
                if (!confirmed.length) return;
                await tx
                  .update(profileErasures)
                  .set({ expiresAt })
                  .where(eq(profileErasures.profileId, profileId));
                await addErasureCommands(tx, profileId, now, metadata);
              })
            )
          )
        ),
      claimCommand: (now, leaseUntil) =>
        query('claim-command', (db) =>
          db.transaction(async (tx) => {
            const [due] = await tx
              .select({
                id: erasureCommands.id,
                target: erasureCommands.target,
                profileId: erasureCommands.profileId,
                attempts: erasureCommands.attempts,
                correlationId: profileErasures.receiptId,
                trace: {
                  traceParent: erasureCommands.traceParent,
                  traceState: erasureCommands.traceState,
                },
              })
              .from(erasureCommands)
              .innerJoin(profileErasures, eq(profileErasures.profileId, erasureCommands.profileId))
              .where(
                and(isNotNull(profileErasures.recordedAt), lte(erasureCommands.nextAttemptAt, now))
              )
              .orderBy(asc(erasureCommands.nextAttemptAt))
              .limit(1)
              .for('update', { of: erasureCommands, skipLocked: true });
            if (!due) return null;
            await tx
              .update(erasureCommands)
              .set({ attempts: due.attempts + 1, nextAttemptAt: leaseUntil })
              .where(eq(erasureCommands.id, due.id));
            return due;
          })
        ),
      postponeCommand: (commandId, until) =>
        query('postpone-command', async (db) => {
          await db
            .update(erasureCommands)
            .set({ nextAttemptAt: until })
            .where(eq(erasureCommands.id, commandId));
        }),
      confirmCommand: (confirmation, now) =>
        query('confirm-command', (db) =>
          db.transaction(async (tx) => {
            const known = and(
              eq(erasureCommands.id, confirmation.commandId),
              eq(erasureCommands.target, confirmation.target)
            );
            // Confirmations of one erasure wait for each other here, or each would see the other's
            // command as still open and the closing ledger entry would never be due.
            const [erasure] = await tx
              .select({
                profileId: profileErasures.profileId,
                receiptId: profileErasures.receiptId,
              })
              .from(profileErasures)
              .innerJoin(erasureCommands, eq(erasureCommands.profileId, profileErasures.profileId))
              .where(known)
              .for('update', { of: profileErasures });
            if (!erasure) return false;
            const confirmed = await tx
              .delete(erasureCommands)
              .where(known)
              .returning({ id: erasureCommands.id });
            if (!confirmed.length) return false;
            const { deletedWallpapers, completedAt } = erasureReceipts;
            await tx
              .update(erasureReceipts)
              .set(
                confirmation.target === 'wallpapers'
                  ? {
                      // A replay deletes Wallpapers that a complete receipt already counted.
                      deletedWallpapers: sql`case when ${completedAt} is null
                        then coalesce(${deletedWallpapers}, 0) + ${confirmation.deletedWallpapers}
                        else ${deletedWallpapers} end`,
                    }
                  : { assetsWithdrawn: true }
              )
              .where(eq(erasureReceipts.id, erasure.receiptId));
            if (await isSettled(tx, erasure.profileId))
              await tx
                .update(profileErasures)
                .set({ ledgerDueAt: now })
                .where(eq(profileErasures.profileId, erasure.profileId));
            return true;
          })
        ),
      replaceCommand: (commandId, retryAt) =>
        query('replace-command', async (db) => {
          const replaced = await db
            .update(erasureCommands)
            .set({ id: erasureCommandId(), nextAttemptAt: retryAt })
            .where(eq(erasureCommands.id, commandId))
            .returning({ id: erasureCommands.id });
          return replaced.length === 1;
        }),
      receipt: (tokenHash) =>
        query('receipt', async (db) => {
          const [receipt] = await db
            .select({
              deletedWallpapers: erasureReceipts.deletedWallpapers,
              assetsWithdrawn: erasureReceipts.assetsWithdrawn,
              identityDeleted: erasureReceipts.identityDeleted,
              completedAt: erasureReceipts.completedAt,
            })
            .from(erasureReceiptTokens)
            .innerJoin(erasureReceipts, eq(erasureReceipts.id, erasureReceiptTokens.receiptId))
            .where(eq(erasureReceiptTokens.hash, tokenHash));
          return receipt ?? null;
        }),
      removeExpired: (now, completedBefore) =>
        query('remove-expired', async (db) => {
          await db.delete(profileErasures).where(
            and(
              lte(profileErasures.expiresAt, now),
              isNull(profileErasures.ledgerDueAt),
              inArray(
                profileErasures.receiptId,
                db
                  .select({ id: erasureReceipts.id })
                  .from(erasureReceipts)
                  .where(eq(erasureReceipts.identityDeleted, true))
              ),
              notExists(
                db
                  .select({ id: erasureCommands.id })
                  .from(erasureCommands)
                  .where(eq(erasureCommands.profileId, profileErasures.profileId))
              ),
              notExists(
                db
                  .select({ id: outboxEvents.id })
                  .from(outboxEvents)
                  .where(
                    and(
                      eq(outboxEvents.aggregateId, profileErasures.profileId),
                      eq(outboxEvents.subject, 'profile.deleted'),
                      isNull(outboxEvents.publishedAt)
                    )
                  )
              )
            )
          );
          await db
            .delete(erasureReceipts)
            .where(
              and(
                lte(erasureReceipts.completedAt, completedBefore),
                notExists(
                  db
                    .select({ id: profileErasures.profileId })
                    .from(profileErasures)
                    .where(eq(profileErasures.receiptId, erasureReceipts.id))
                )
              )
            );
        }),
    });
  })
);
