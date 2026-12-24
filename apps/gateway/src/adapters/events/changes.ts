import type { ProjectionChange } from '../../capabilities/projection/index.js';

/** An unapplied deletion leaves an erased Profile visible, so it is retried for about a day. */
export function deliveryLimit(change: ProjectionChange): number {
  return change._tag === 'ProfileDeleted' ? 2880 : 4;
}

/** The Profile, Wallpaper or Asset that a change is about. */
export function subjectId(change: ProjectionChange): string {
  switch (change._tag) {
    case 'ProfilePublished':
      return change.profile.id;
    case 'ProfileDeleted':
      return change.profileId;
    case 'AssetCapabilitiesAnnounced':
      return change.snapshot.assetId;
    case 'AssetColorsMeasured':
      return change.assetId;
    default:
      return change.wallpaperId;
  }
}
