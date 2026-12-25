import { and, asc, desc, eq, inArray, lte, notExists, notInArray, sql } from 'drizzle-orm';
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
              .innerJoin(erasureReceipts, receiptOfErasure)
              .where(
                and(
                  eq(erasureReceipts.identityDeleted, false),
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
              .where(lte(erasureCommands.nextAttemptAt, now))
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
            // command as still open and neither would complete the receipt.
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
            const open = await tx
              .select({ id: erasureCommands.id })
              .from(erasureCommands)
              .where(eq(erasureCommands.profileId, erasure.profileId))
              .limit(1);
            const { deletedWallpapers, identityDeleted } = erasureReceipts;
            await tx
              .update(erasureReceipts)
              .set({
                ...(confirmation.target === 'wallpapers'
                  ? {
                      deletedWallpapers: sql`coalesce(${deletedWallpapers}, 0) + ${confirmation.deletedWallpapers}`,
                    }
                  : { assetsWithdrawn: true }),
                ...(open.length
                  ? {}
                  : {
                      completedAt: sql`case when ${identityDeleted} then ${now.toISOString()}::timestamptz end`,
                    }),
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
          await db
            .delete(profileErasures)
            .where(
              and(
                lte(profileErasures.expiresAt, now),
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
