import type { OwnerProfile, Profile, ProfilePictureHdr, ProfilePolicy } from './contract.js';

/** Resolve all owner-facing limits and historical-handle availability in one place. */
export function describeOwnerProfile(
  profile: Profile,
  aliases: OwnerProfile['aliases'],
  history: Array<{ handle: string; eligibleUntil: string }>,
  claims: readonly { handle: string; profileId: string }[],
  pictureImportStatus: OwnerProfile['pictureImportStatus'],
  policy: ProfilePolicy,
  pictureHdr?: ProfilePictureHdr | null
): OwnerProfile {
  const retained = new Set(
    aliases.filter((alias) => alias.expiresAt === null).map((alias) => alias.handle)
  );
  const claimedByOthers = new Set(
    claims.filter((claim) => claim.profileId !== profile.id).map((claim) => claim.handle)
  );
  return {
    ...profile,
    ...(pictureHdr ? { pictureHdr } : {}),
    aliases,
    pictureImportStatus,
    biographyMaxLength: policy.profileBiographyMaxLength,
    retainedAliasLimit: policy.profileRetainedAliasLimit,
    pictureUploadLimits: {
      maxBytes: policy.profilePictureMaxBytes,
      maxPixels: policy.profilePictureMaxPixels,
      maxDecodedBytes: policy.profilePictureMaxDecodedBytes,
    },
    historicalHandles: history
      .filter((entry) => entry.handle !== profile.handle && !retained.has(entry.handle))
      .map((entry) => ({
        ...entry,
        unavailableReason: claimedByOthers.has(entry.handle)
          ? 'claimed'
          : retained.size >= policy.profileRetainedAliasLimit
            ? 'alias-limit'
            : null,
      })),
  };
}
