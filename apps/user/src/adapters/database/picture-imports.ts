import { eq } from 'drizzle-orm';
import { profilePictureImports } from '../../db/schema.js';
import {
  isPendingAttachment,
  persistAttachment,
  selectedAttachment,
} from './attachment-transactions.js';
import type { DatabaseTransaction } from './types.js';

/** Ends a Profile's Clerk picture import for good, also while a worker runs it. Its unfinished
 * attachment is cancelled and its Asset deleted. The caller holds the Profile row lock. */
export async function endPictureImport(tx: DatabaseTransaction, profileId: string) {
  await tx
    .update(profilePictureImports)
    .set({ status: 'complete', sourceUrl: null, leaseToken: null, leaseUntil: null })
    .where(eq(profilePictureImports.profileId, profileId));
  const attachment = await selectedAttachment(tx, profileId);
  if (attachment?.origin !== 'clerk-import' || !isPendingAttachment(attachment)) return;
  attachment.state = 'cancelled';
  if (attachment.assetId) attachment.deletion = 'pending';
  await persistAttachment(tx, attachment);
}
