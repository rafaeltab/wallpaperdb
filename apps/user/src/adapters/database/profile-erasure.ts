import { randomUUID } from 'node:crypto';
import { PROFILE_DELETED_SUBJECT, type ProfileDeletedEvent } from '@wallpaperdb/events';
import { eq, sql } from 'drizzle-orm';
import { ulid } from 'ulid';
import {
  erasureCommands,
  erasureReceipts,
  handleClaims,
  outboxEvents,
  pictureAssetCapabilities,
  pictureAttachmentIntents,
  profileErasures,
  profilePictureImports,
  profiles,
  wallpaperOwnership,
} from '../../db/schema.js';
import { eraseAttachments } from './attachment-transactions.js';
import { endPictureImport } from './picture-imports.js';
import type { ProfileEventTraceMetadata } from './profile-events.js';
import type { DatabaseClient, DatabaseTransaction } from './types.js';

/** Creating rows about a User that no Profile row guards must hold this lock while checking
 * the fence, or a concurrent erasure could miss them. */
export async function lockProfileIdentity(tx: DatabaseTransaction, profileId: string) {
  await tx.execute(
    sql`SELECT pg_advisory_xact_lock(hashtextextended(${`user.profile:${profileId}`}, 0))`
  );
}

export async function isProfileErased(
  reader: Pick<DatabaseClient, 'select'>,
  profileId: string
): Promise<boolean> {
  const rows = await reader
    .select({ id: profileErasures.profileId })
    .from(profileErasures)
    .where(eq(profileErasures.profileId, profileId));
  return rows.length > 0;
}

export const erasureCommandId = () => `erase_${randomUUID()}`;

/** The caller holds the lock on the fence. */
export async function addErasureCommands(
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

/** Beats every version that a restored service can hold. Asset stores versions as 32-bit integers. */
const LAST_VERSION = 2 ** 31 - 1;

/** Supersedes all events about the Profile that were not published yet. */
export async function announceDeletion(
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
export async function eraseProfile(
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
