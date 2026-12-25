import { Context, Data, type Effect } from 'effect';
import type { AliasClaimReference, ProfilePictureHdr } from '../profile/index.js';

export class MaintenanceFailure extends Data.TaggedError('MaintenanceFailure')<{
  readonly operation: string;
  readonly cause: unknown;
}> {}

export interface EventReference {
  readonly id: string;
  readonly createdAt: Date;
}

export interface DueAlias extends AliasClaimReference {
  readonly expiresAt: Date;
}

export interface BatchResult {
  readonly completed: number;
  readonly failed: number;
}

export interface WallpaperOwnership {
  readonly wallpaperId: string;
  readonly profileId: string;
}

export interface AssetPictureCapabilities {
  readonly assetId: string;
  readonly revision: bigint;
  readonly terminal: boolean;
  readonly hdr: ProfilePictureHdr | null;
}

/** Reads only unpublished Profile events in stable creation/identity order, in pages of 100. */
export interface MaintenanceStore {
  /** Due aliases in expiry/Handle order, at most 100. Expiry must recheck the claim before changing it. */
  dueAliases(now: Date, after?: DueAlias): Effect.Effect<readonly DueAlias[], MaintenanceFailure>;
  pendingEvents(
    after?: EventReference
  ): Effect.Effect<readonly EventReference[], MaintenanceFailure>;
  /** Marks only the identified, still unpublished event after its publication was acknowledged.
   * A published Profile deletion is removed instead, because it names an erased User. */
  markPublished(id: string, now: Date): Effect.Effect<void, MaintenanceFailure>;
  /** Only acknowledged Profile evidence at/before cutoff is eligible; pages contain at most 100. */
  expiredEvents(
    cutoff: Date,
    after?: EventReference
  ): Effect.Effect<readonly EventReference[], MaintenanceFailure>;
  /** Rechecks publication, subject and cutoff before deletion; unrelated records never change. */
  deleteExpiredEvent(id: string, cutoff: Date): Effect.Effect<boolean, MaintenanceFailure>;
  /** Deletes at most one bounded batch of picture attachment publications published at or before
   * the cutoff. Zero means none remain. Work that is not published is never eligible. */
  prunePublishedAttachments(cutoff: Date): Effect.Effect<number, MaintenanceFailure>;
  /** The first accepted owner remains immutable under concurrent duplicates and later conflicting
   * facts. Facts about an erased Profile or a deleted Wallpaper are dropped. */
  recordWallpaperOwnership(ownership: WallpaperOwnership): Effect.Effect<void, MaintenanceFailure>;
  /** Records the latest revision of an Asset's compact HDR picture facts; terminal snapshots are final. */
  recordAssetCapabilities(
    capabilities: AssetPictureCapabilities
  ): Effect.Effect<void, MaintenanceFailure>;
  /** Removes the ownership and remembers the Wallpaper ID as deleted from now. */
  removeWallpaperOwnership(wallpaperId: string, now: Date): Effect.Effect<void, MaintenanceFailure>;
  /** Forgets Wallpapers whose latest deletion notice arrived at or before the cutoff. */
  forgetDeletedWallpapers(cutoff: Date): Effect.Effect<void, MaintenanceFailure>;
}

export const MaintenanceStore = Context.Service<MaintenanceStore>(
  'wallpaperdb.user.maintenance.MaintenanceStore'
);

/** Publishes the recorded event using its original identity; success requires durable broker acceptance. */
export interface ProfileEvents {
  publish(eventId: string): Effect.Effect<void, MaintenanceFailure>;
}

export const ProfileEvents = Context.Service<ProfileEvents>(
  'wallpaperdb.user.maintenance.ProfileEvents'
);

export interface WallpaperHistory {
  /** When the oldest Wallpaper event that can still be replayed arrived. Null when none is left. */
  oldest(): Effect.Effect<Date | null, MaintenanceFailure>;
}

export const WallpaperHistory = Context.Service<WallpaperHistory>(
  'wallpaperdb.user.maintenance.WallpaperHistory'
);

export interface Maintenance {
  expireAliases(
    now: Date,
    isStopping?: () => boolean
  ): Effect.Effect<BatchResult, MaintenanceFailure>;
  publishPending(isStopping?: () => boolean): Effect.Effect<BatchResult, MaintenanceFailure>;
  cleanupEvents(
    now: Date,
    isStopping?: () => boolean
  ): Effect.Effect<{ deleted: number; failed: number }, MaintenanceFailure>;
  /** Prunes transactional outbox rows seven days after publication, one batch at a time. */
  prunePublications(
    now: Date,
    isStopping?: () => boolean
  ): Effect.Effect<number, MaintenanceFailure>;
  recordWallpaperOwnership(ownership: WallpaperOwnership): Effect.Effect<void, MaintenanceFailure>;
  recordAssetCapabilities(
    capabilities: AssetPictureCapabilities
  ): Effect.Effect<void, MaintenanceFailure>;
  wallpaperDeleted(wallpaperId: string): Effect.Effect<void, MaintenanceFailure>;
  /** Forgets deleted Wallpapers once no publication of them can still arrive. */
  forgetDeletedWallpapers(now: Date): Effect.Effect<void, MaintenanceFailure>;
}

export const Maintenance = Context.Service<Maintenance>('wallpaperdb.user.maintenance.Maintenance');
