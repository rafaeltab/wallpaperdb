import { and, eq, isNull, or } from 'drizzle-orm';
import type { PictureAttachment } from '../../capabilities/picture-attachments/index.js';
import {
  attachmentOutbox,
  attachmentQuarantine,
  pictureAttachmentIntents,
  pictureAttachmentSlots,
} from '../../db/schema.js';
import type { DatabaseTransaction } from './types.js';

export function isPendingAttachment(intent: PictureAttachment | null): boolean {
  return (
    intent !== null &&
    ['creating-asset', 'awaiting-source', 'accepting-source'].includes(intent.state)
  );
}

/** Caller holds Profile then intent locks. Reconcile durable duties in the same transaction
 * as the ordinary transition or delivery closure; the summary boolean is never its own cause. */
export async function reconcileAttention(tx: DatabaseTransaction, intent: PictureAttachment) {
  const pending = await tx
    .select({ id: attachmentQuarantine.id })
    .from(attachmentQuarantine)
    .where(
      and(
        isNull(attachmentQuarantine.recoveredAt),
        or(
          eq(attachmentQuarantine.applicationReference, intent.id),
          intent.assetId ? eq(attachmentQuarantine.assetId, intent.assetId) : undefined
        )
      )
    )
    .limit(1);
  const otherConfirmation = pending.length > 0;
  const outbox = await tx
    .select({ id: attachmentOutbox.id, status: attachmentOutbox.status })
    .from(attachmentOutbox)
    .where(eq(attachmentOutbox.attachmentId, intent.id));
  const publications = outbox
    .filter(
      (row) =>
        row.status === 'quarantined' ||
        (row.status !== 'published' && intent.attentionPublications?.includes(row.id))
    )
    .map((row) => row.id);
  if (publications.length) intent.attentionPublications = publications;
  else delete intent.attentionPublications;
  intent.attentionRequired =
    otherConfirmation ||
    publications.length > 0 ||
    (intent.deletion === 'pending' && intent.deletionRejected === true);
  await tx
    .update(pictureAttachmentIntents)
    .set({ state: intent })
    .where(eq(pictureAttachmentIntents.id, intent.id));
}

/** The caller owns the Profile row lock. These writes share its local transaction. */
export async function persistAttachment(
  tx: DatabaseTransaction,
  intent: PictureAttachment,
  creation = false
) {
  await tx
    .insert(pictureAttachmentIntents)
    .values({
      id: intent.id,
      profileId: intent.profileId,
      key: intent.key,
      assetId: intent.assetId,
      state: intent,
    })
    .onConflictDoUpdate({
      target: pictureAttachmentIntents.id,
      set: { assetId: intent.assetId, state: intent },
    });
  const deleting = intent.deletion === 'pending' && intent.assetId !== null;
  if (creation || deleting) {
    const eventId = creation ? intent.creationEventId : intent.deletionEventId;
    await tx
      .insert(attachmentOutbox)
      .values({
        id: eventId,
        attachmentId: intent.id,
        destination: creation ? 'asset-create' : 'asset-delete',
        event: {
          specversion: '1.0',
          id: eventId,
          source: 'https://wallpaperdb/user',
          type: creation ? 'asset.command.create' : 'asset.command.delete',
          time: creation ? intent.createdAt : new Date().toISOString(),
          datacontenttype: 'application/json',
          correlationid: intent.id,
          ...intent.trace,
          data: creation
            ? {
                commandId: intent.commandId,
                applicationReference: intent.id,
                assetType: 'picture',
                ownerSubject: intent.profileId,
              }
            : {
                commandId: intent.deleteCommandId,
                applicationReference: intent.id,
                assetId: intent.assetId,
              },
        },
      })
      .onConflictDoNothing();
  }
  await reconcileAttention(tx, intent);
}

/** The Profile row lock serializes the selected intent across both adapters. */
export async function selectedAttachment(tx: DatabaseTransaction, profileId: string) {
  const [slot] = await tx
    .select()
    .from(pictureAttachmentSlots)
    .where(eq(pictureAttachmentSlots.profileId, profileId));
  if (!slot) return null;
  const [record] = await tx
    .select()
    .from(pictureAttachmentIntents)
    .where(eq(pictureAttachmentIntents.id, slot.intentId))
    .for('update');
  return record?.state ?? null;
}

/** The caller commits the Profile change and this stable delete duty together.
 * Other Profile mutations only fence unfinished attachment. Picture unlink also
 * cancels the attached intent for precisely the former Asset. */
export async function fencePendingAttachment(
  tx: DatabaseTransaction,
  profileId: string,
  formerAssetId: string | null = null
) {
  const intent = await selectedAttachment(tx, profileId);
  const removed = intent?.state === 'attached' && intent.assetId === formerAssetId;
  if (!intent || (!removed && !isPendingAttachment(intent))) return;
  intent.state = removed ? 'cancelled' : 'conflicted';
  if (intent.assetId) intent.deletion = 'pending';
  await persistAttachment(tx, intent);
}
