import { and, asc, desc, eq, isNull, lte, notExists, notInArray, sql } from 'drizzle-orm';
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
  profileErasures,
} from '../../db/schema.js';
import {
  addErasureCommands,
  currentTrace,
  Database,
  type DatabaseTransaction,
  databaseDiagnostic,
  erasureCommandId,
  eraseProfile,
} from '../database/index.js';

const unfinished = isNull(profileErasures.expiresAt);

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
      claimIdentityDeletion: (now, leaseUntil) =>
        query('claim-identity-deletion', (db) =>
          db.transaction(async (tx) => {
            const [due] = await tx
              .select({ profileId: profileErasures.profileId, attempts: profileErasures.attempts })
              .from(profileErasures)
              .where(and(unfinished, lte(profileErasures.nextAttemptAt, now)))
              .orderBy(asc(profileErasures.nextAttemptAt))
              .limit(1)
              .for('update', { skipLocked: true });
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
            .where(and(eq(profileErasures.profileId, profileId), unfinished));
        }),
      confirmIdentityDeletion: (profileId, now, expiresAt) =>
        query('confirm-identity-deletion', (db) =>
          db.transaction(async (tx) => {
            const [confirmed] = await tx
              .update(profileErasures)
              .set({ expiresAt })
              .where(and(eq(profileErasures.profileId, profileId), unfinished))
              .returning({ receiptId: profileErasures.receiptId });
            if (!confirmed) return;
            await tx
              .update(erasureReceipts)
              .set({ identityDeleted: true })
              .where(eq(erasureReceipts.id, confirmed.receiptId));
            await addErasureCommands(tx, profileId, now);
          })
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
              })
              .from(erasureCommands)
              .where(lte(erasureCommands.nextAttemptAt, now))
              .orderBy(asc(erasureCommands.nextAttemptAt))
              .limit(1)
              .for('update', { skipLocked: true });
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
      confirmCommand: ({ commandId, target, count }, now) =>
        query('confirm-command', (db) =>
          db.transaction(async (tx) => {
            const known = and(
              eq(erasureCommands.id, commandId),
              eq(erasureCommands.target, target)
            );
            // Confirmations of one erasure wait for each other here, or each would see the other's
            // command as still open and neither would complete the receipt.
            const [erasure] = await tx
              .select({
                profileId: profileErasures.profileId,
                receiptId: profileErasures.receiptId,
                expiresAt: profileErasures.expiresAt,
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
            const open = await tx
              .select({ id: erasureCommands.id })
              .from(erasureCommands)
              .where(eq(erasureCommands.profileId, erasure.profileId))
              .limit(1);
            const { deletedWallpapers, withdrawnAssets } = erasureReceipts;
            await tx
              .update(erasureReceipts)
              .set({
                ...(target === 'wallpapers'
                  ? { deletedWallpapers: sql`coalesce(${deletedWallpapers}, 0) + ${count}` }
                  : { withdrawnAssets: sql`coalesce(${withdrawnAssets}, 0) + ${count}` }),
                ...(erasure.expiresAt && !open.length ? { completedAt: now } : {}),
              })
              .where(eq(erasureReceipts.id, erasure.receiptId));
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
              withdrawnAssets: erasureReceipts.withdrawnAssets,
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
          await db
            .delete(profileErasures)
            .where(
              and(
                lte(profileErasures.expiresAt, now),
                notExists(
                  db
                    .select({ id: erasureCommands.id })
                    .from(erasureCommands)
                    .where(eq(erasureCommands.profileId, profileErasures.profileId))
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
