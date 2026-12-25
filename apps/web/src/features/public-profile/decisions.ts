import { normalizeProfilePictureHdr, type ProfilePictureHdr } from './picture-hdr-policy';

export function profileInitials(displayName: string): string {
  const words = displayName.trim().split(/\s+/).filter(Boolean);
  return `${words[0]?.[0] ?? '?'}${words.length > 1 ? (words.at(-1)?.[0] ?? '') : ''}`.toUpperCase();
}

export function profileFallbackColor(profileId: string): string {
  let hash = 0;
  for (const character of profileId) hash = (hash * 31 + character.charCodeAt(0)) >>> 0;
  return `hsl(${hash % 360} 58% 42%)`;
}

export function canonicalProfileOutcome<Profile>(
  resolution: { profile: Profile; canonicalHandle: string } | null,
  requestedHandle?: string
):
  | { kind: 'missing' }
  | { kind: 'redirect'; handle: string }
  | { kind: 'profile'; profile: Profile } {
  if (!resolution) return { kind: 'missing' };
  if (requestedHandle !== resolution.canonicalHandle)
    return { kind: 'redirect', handle: resolution.canonicalHandle };
  return { kind: 'profile', profile: resolution.profile };
}
export function embeddedWallpaperState<Asset>(
  wallpaper: { wallpaperId: string; profileId: string; asset: Asset | null } | null | undefined,
  wallpaperId: string,
  profileId: string
) {
  const asset = wallpaper?.asset ?? undefined;
  const matches = wallpaper?.wallpaperId === wallpaperId && wallpaper.profileId === profileId;
  return {
    asset,
    matches,
    retryable: !wallpaper || (matches && !asset),
    available: Boolean(matches && asset),
  };
}
export function projectionRetryDelay(
  attempt: number,
  admissionDenied: boolean
): number | undefined {
  return admissionDenied || attempt >= 3 ? undefined : 1000 * 2 ** attempt;
}
type RawPictureHdr = {
  readonly format: string;
  readonly motion: string;
  readonly gamut: string;
};
type PictureSource = {
  id: string;
  displayName: string;
  version?: number;
  picture?: { id: string; hdr?: RawPictureHdr | null } | null;
  pictureAssetId?: string | null;
  pictureHdr?: RawPictureHdr | null;
};
function resolvePictureHdr(
  profile: PictureSource,
  owner: PictureSource | null,
  pictureId: string | null
): ProfilePictureHdr | null {
  if (!pictureId) return null;
  if (!owner) return normalizeProfilePictureHdr(profile.picture?.hdr);
  const ownerHdr = normalizeProfilePictureHdr(owner.pictureHdr);
  if (ownerHdr) return ownerHdr;
  // When owner cache predates post-inspection capabilities for the same Asset, adopt fresh public facts.
  return !('pictureAssetId' in profile) && pictureId === profile.picture?.id
    ? normalizeProfilePictureHdr(profile.picture?.hdr)
    : null;
}

export function resolveProfilePicture(
  profile: PictureSource,
  cachedOwner: (PictureSource & { version: number }) | null | undefined
) {
  const owner =
    'pictureAssetId' in profile
      ? profile
      : cachedOwner && resolveProfileContent(profile, cachedOwner) === cachedOwner
        ? cachedOwner
        : null;
  const pictureId = (owner ? owner.pictureAssetId : profile.picture?.id) || null;
  return {
    id: profile.id,
    displayName: owner?.displayName ?? profile.displayName,
    pictureId,
    hdr: resolvePictureHdr(profile, owner, pictureId),
  };
}

export function resolveProfileContent<Profile extends { id: string; version?: number }>(
  profile: Profile,
  owner: Profile | null | undefined
): Profile {
  return owner?.id === profile.id && (owner.version ?? 0) >= (profile.version ?? 0)
    ? owner
    : profile;
}
