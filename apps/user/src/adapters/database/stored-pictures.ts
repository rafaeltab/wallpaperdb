import { and, eq } from 'drizzle-orm';
import type { Profile } from '../../capabilities/profile/index.js';
import { profilePictureAssets } from '../../db/schema.js';
import type { DatabaseTransaction } from './types.js';

type PictureHolder = Pick<Profile, 'id' | 'pictureAssetId'>;

const currentStoredPicture = (profile: PictureHolder) =>
  and(
    eq(profilePictureAssets.id, profile.pictureAssetId ?? ''),
    eq(profilePictureAssets.profileId, profile.id)
  );

/** Whether User's own storage holds the current picture, instead of an Asset. */
export async function hasStoredPicture(
  tx: DatabaseTransaction,
  profile: PictureHolder
): Promise<boolean> {
  const rows = await tx
    .select({ id: profilePictureAssets.id })
    .from(profilePictureAssets)
    .where(currentStoredPicture(profile));
  return rows.length > 0;
}

/** The caller owns the Profile row lock and replaces the picture in the same transaction. */
export async function retireStoredPicture(
  tx: DatabaseTransaction,
  profile: PictureHolder,
  now: Date,
  evidenceRetentionDays: number
) {
  await tx
    .update(profilePictureAssets)
    .set({
      state: 'retired',
      retiredAt: now,
      expiresAt: new Date(now.getTime() + evidenceRetentionDays * 86400000),
    })
    .where(currentStoredPicture(profile));
}
