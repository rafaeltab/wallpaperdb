import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { PROFILE_DELETED_SUBJECT, type ProfileDeletedEvent } from '@wallpaperdb/events';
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
import { Clock, Effect } from 'effect';
import { ulid } from 'ulid';
import {
  type ErasureCommand,
  type ErasureConfirmation,
  ErasureFailure,
  type ErasureReceipt,
  type LedgerEntry,
  receiptTokenLimit,
} from '../../capabilities/erasure/index.js';
import {
  erasureCommands,
  erasureReceipts,
  erasureReceiptTokens,
  handleClaims,
  outboxEvents,
  pictureAssetCapabilities,
  pictureAttachmentIntents,
  profileErasures,
  profilePictureImports,
  profiles,
  wallpaperOwnership,
} from '../../db/schema.js';
import {
  currentTrace,
  type Database,
  type DatabaseTransaction,
  databaseDiagnostic,
  endPictureImport,
  eraseAttachments,
  lockProfileIdentity,
  type ProfileEventTraceMetadata,
} from '../database/index.js';

export interface DueLedgerEntry extends LedgerEntry {
  /** Nothing was left to erase when this entry was claimed. */
  readonly closing: boolean;
}

const tokenBytes = 32;
const tokenShape = /^[A-Za-z0-9_-]{43}$/;
/** The token has too much entropy to guess, so its hash needs no salt or work factor. */
const sha256 = (token: string) => createHash('sha256').update(token).digest('hex');

export function issueReceiptToken(): { readonly token: string; readonly hash: string } {
  const token = randomBytes(tokenBytes).toString('base64url');
  return { token, hash: sha256(token) };
}

export function hashReceiptToken(token: string): string | null {
  return tokenShape.test(token) ? sha256(token) : null;
}

const receiptOfErasure = eq(erasureReceipts.id, profileErasures.receiptId);
const erasureCommandId = () => `erase_${randomUUID()}`;
/** Beats every version that a restored service can hold. Asset stores versions as 32-bit integers. */
const LAST_VERSION = 2 ** 31 - 1;

/** The caller holds the lock on the fence. */
async function addErasureCommands(
  tx: DatabaseTransaction,
  profileId: string,
  dueAt: Date,
  trace: ProfileEventTraceMetadata
) {
  await tx.insert(erasureCommands).values(
    (['wallpapers', 'assets'] as const).map((target) => ({
      id: erasureCommandId(),
      profileId,
      target,
      nextAttemptAt: dueAt,
      ...trace,
    }))
  );
}

/** Supersedes all events about the Profile that were not published yet. */
async function announceDeletion(
  tx: DatabaseTransaction,
  profileId: string,
  now: Date,
  metadata: ProfileEventTraceMetadata,
  version = LAST_VERSION
) {
  await tx.delete(outboxEvents).where(eq(outboxEvents.aggregateId, profileId));
  const event: ProfileDeletedEvent = {
    eventId: `evt_${ulid()}`,
    eventType: PROFILE_DELETED_SUBJECT,
    timestamp: now.toISOString(),
    profile: { id: profileId, version },
  };
  await tx.insert(outboxEvents).values({
    id: event.eventId,
    subject: event.eventType,
    aggregateId: profileId,
    payload: event,
    createdAt: now,
    ...metadata,
  });
}

/** Returns the receipt of the erasure, whether it started now or earlier. */
async function eraseProfile(
  tx: DatabaseTransaction,
  profileId: string,
  now: Date,
  metadata: ProfileEventTraceMetadata
): Promise<string> {
  await lockProfileIdentity(tx, profileId);
  const [fence] = await tx
    .select({ receiptId: profileErasures.receiptId })
    .from(profileErasures)
    .where(eq(profileErasures.profileId, profileId));
  if (fence) return fence.receiptId;
  const receiptId = randomUUID();
  await tx.insert(erasureReceipts).values({ id: receiptId });
  await tx
    .insert(profileErasures)
    .values({ profileId, nextAttemptAt: now, startedAt: now, ledgerDueAt: now, receiptId });
  await addErasureCommands(tx, profileId, now, metadata);
  await tx.delete(wallpaperOwnership).where(eq(wallpaperOwnership.profileId, profileId));
  const [profile] = await tx
    .select({ version: profiles.version, pictureAssetId: profiles.pictureAssetId })
    .from(profiles)
    .where(eq(profiles.id, profileId))
    .for('update');
  if (!profile) return receiptId;
  const attachmentAssets = await tx
    .select({ assetId: pictureAttachmentIntents.assetId })
    .from(pictureAttachmentIntents)
    .where(eq(pictureAttachmentIntents.profileId, profileId));
  const pictureAssetIds = [
    ...new Set(
      [profile.pictureAssetId, ...attachmentAssets.map(({ assetId }) => assetId)].filter(
        (id): id is string => id !== null
      )
    ),
  ];
  if (pictureAssetIds.length)
    await tx
      .insert(pictureAssetCapabilities)
      .values(
        pictureAssetIds.map((assetId) => ({
          assetId,
          revision: 1n,
          terminal: true,
          hdrFormat: null,
          hdrMotion: null,
          hdrGamut: null,
        }))
      )
      .onConflictDoUpdate({
        target: pictureAssetCapabilities.assetId,
        set: { terminal: true, hdrFormat: null, hdrMotion: null, hdrGamut: null },
      });
  await endPictureImport(tx, profileId);
  await eraseAttachments(tx, profileId);
  await tx.delete(profilePictureImports).where(eq(profilePictureImports.profileId, profileId));
  await tx.delete(handleClaims).where(eq(handleClaims.profileId, profileId));
  await tx.delete(profiles).where(eq(profiles.id, profileId));
  await announceDeletion(tx, profileId, now, metadata, profile.version + 1);
  return receiptId;
}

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

function query<A>(
  database: Database,
  operation: string,
  run: (db: Parameters<Parameters<Database['run']>[0]>[0]) => Promise<A>
) {
  return Effect.tryPromise({
    try: (signal) => database.run(run, signal),
    catch: (cause) => new ErasureFailure({ operation, cause: databaseDiagnostic(cause) }),
  }).pipe(
    Effect.tapError((failure) =>
      Effect.logError('Erasure persistence failed', { operation, cause: failure.cause })
    ),
    Effect.withSpan(`erasure.store.${operation}`)
  );
}

export function beginErasure(database: Database, profileId: string, now: Date, tokenHash?: string) {
  return currentTrace.pipe(
    Effect.flatMap((metadata) =>
      query(database, 'begin', (db) =>
        db.transaction(async (tx) => {
          const receiptId = await eraseProfile(tx, profileId, now, metadata);
          if (tokenHash !== undefined) await addToken(tx, receiptId, tokenHash);
        })
      )
    )
  );
}

export function claimLedgerEntry(
  database: Database,
  now: Date,
  leaseUntil: Date
): Effect.Effect<DueLedgerEntry | null, ErasureFailure> {
  return query(database, 'claim-ledger-entry', (db) =>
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
  );
}

export function postponeLedgerEntry(database: Database, profileId: string, until: Date) {
  return query(database, 'postpone-ledger-entry', async (db) => {
    await db
      .update(profileErasures)
      .set({ ledgerDueAt: until })
      .where(and(eq(profileErasures.profileId, profileId), isNotNull(profileErasures.ledgerDueAt)));
  });
}

export function ledgerEntryStored(
  database: Database,
  { profileId, closing }: DueLedgerEntry,
  now: Date,
  nextAt: Date
) {
  return query(database, 'ledger-entry-stored', (db) =>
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
          .where(and(eq(erasureReceipts.id, fence.receiptId), isNull(erasureReceipts.completedAt)));
    })
  );
}

export function replayEntry(database: Database, entry: LedgerEntry, now: Date, fenceUntil: Date) {
  return currentTrace.pipe(
    Effect.flatMap((metadata) =>
      query(database, 'replay', (db) =>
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
  );
}

export function openCommands(database: Database, profileIds: readonly string[]) {
  return query(database, 'open-commands', async (db) => {
    const [open] = await db
      .select({ count: count() })
      .from(erasureCommands)
      .where(inArray(erasureCommands.profileId, [...profileIds]));
    return open?.count ?? 0;
  });
}

export function claimIdentityDeletion(database: Database, now: Date, leaseUntil: Date) {
  return query(database, 'claim-identity-deletion', (db) =>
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
  );
}

export function retryIdentityDeletion(database: Database, profileId: string, at: Date) {
  return query(database, 'retry-identity-deletion', async (db) => {
    await db
      .update(profileErasures)
      .set({ nextAttemptAt: at })
      .where(eq(profileErasures.profileId, profileId));
  });
}

export function confirmIdentityDeletion(
  database: Database,
  profileId: string,
  now: Date,
  expiresAt: Date
) {
  return currentTrace.pipe(
    Effect.flatMap((metadata) =>
      query(database, 'confirm-identity-deletion', (db) =>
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
  );
}

export function claimCommand(
  database: Database,
  now: Date,
  leaseUntil: Date
): Effect.Effect<ErasureCommand | null, ErasureFailure> {
  return query(database, 'claim-command', (db) =>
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
        .where(and(isNotNull(profileErasures.recordedAt), lte(erasureCommands.nextAttemptAt, now)))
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
  );
}

export function postponeCommand(database: Database, commandId: string, until: Date) {
  return query(database, 'postpone-command', async (db) => {
    await db
      .update(erasureCommands)
      .set({ nextAttemptAt: until })
      .where(eq(erasureCommands.id, commandId));
  });
}

export const confirmCommand = Effect.fn('erasure.command-confirmed')(function* (
  database: Database,
  confirmation: ErasureConfirmation
) {
  const now = new Date(yield* Clock.currentTimeMillis);
  const applied = yield* query(database, 'confirm-command', (db) =>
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
  );
  return applied ? ('applied' as const) : ('ignored' as const);
});

export function replaceCommand(database: Database, commandId: string, retryAt: Date) {
  return query(database, 'replace-command', async (db) => {
    const replaced = await db
      .update(erasureCommands)
      .set({ id: erasureCommandId(), nextAttemptAt: retryAt })
      .where(eq(erasureCommands.id, commandId))
      .returning({ id: erasureCommands.id });
    return replaced.length === 1;
  });
}

export function readReceipt(
  database: Database,
  tokenHash: string
): Effect.Effect<ErasureReceipt | null, ErasureFailure> {
  return query(database, 'receipt', async (db) => {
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
  });
}

export function removeExpiredErasures(database: Database, now: Date, completedBefore: Date) {
  return query(database, 'remove-expired', async (db) => {
    await db
      .delete(profileErasures)
      .where(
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
  });
}
