import { Context, Data, type Effect } from 'effect';
import type { ProfilePrincipal, ProfileRejection } from '../profile/index.js';

export interface ExportedProfile {
  readonly id: string;
  readonly displayName: string;
  readonly handle: string;
  readonly biographyMarkdown: string;
  readonly version: number;
  readonly lastHandleChangedAt: Date | null;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}
export interface ExportedAlias {
  readonly handle: string;
  readonly createdAt: string;
  readonly expiresAt: string | null;
}
export interface ExportedProfileEvent {
  readonly id: string;
  readonly type: string;
  readonly occurredAt: string;
  /** The recorded change and the Profile it produced, without storage locations. */
  readonly change: Readonly<Record<string, unknown>>;
  readonly profile: Readonly<Record<string, unknown>>;
}
/** What User itself holds. A null Profile is a normal state: Wallpapers may precede it. */
export interface ProfileRecords {
  readonly profile: ExportedProfile | null;
  readonly aliases: readonly ExportedAlias[];
  readonly pictureAssetId: string | null;
  readonly events: readonly ExportedProfileEvent[];
  /** User's own ownership records, in ID order. They overlap with the Wallpapers their owner
   * returns, and are the only trace here of ones the Wallpaper application does not hold. */
  readonly ownedWallpaperIds: readonly string[];
}
export interface ContributedWallpaper {
  readonly wallpaperId: string;
  readonly state: string;
  readonly assetId: string | null;
  readonly sourceId: string | null;
  readonly createdAt: string;
}
export interface OwnedAsset {
  readonly assetId: string;
  readonly applicationId: string;
  readonly assetType: string;
  readonly createdAt: string;
}
export interface AccessExport extends ProfileRecords {
  readonly exportedAt: Date;
  readonly profileId: string;
  readonly wallpapers: readonly ContributedWallpaper[];
  readonly assets: readonly OwnedAsset[];
}

export class AccessExportUnavailable extends Data.TaggedError('AccessExportUnavailable')<{
  readonly owner: 'user' | 'wallpaper' | 'asset';
  readonly cause: unknown;
}> {}

export type AccessExportOutcome =
  | { readonly _tag: 'Exported'; readonly data: AccessExport }
  | ProfileRejection;

/** One consistent snapshot: the events never include a change the returned Profile lacks.
 * Events are in occurrence order and strictly newer than the cutoff. Null means the User
 * is erased, unlike a User who never had a Profile. */
export interface ProfileRecordStore {
  readonly read: (
    profileId: string,
    eventsAfter: Date
  ) => Effect.Effect<ProfileRecords | null, AccessExportUnavailable>;
  readonly isErased: (profileId: string) => Effect.Effect<boolean, AccessExportUnavailable>;
}
export const ProfileRecordStore = Context.Service<ProfileRecordStore>(
  'wallpaperdb.user.access-export.ProfileRecordStore'
);
/** Every read returns the complete set from its authoritative owner, or fails. */
export interface OwnedRecords {
  readonly wallpapers: (
    profileId: string
  ) => Effect.Effect<readonly ContributedWallpaper[], AccessExportUnavailable>;
  readonly assets: (
    profileId: string
  ) => Effect.Effect<readonly OwnedAsset[], AccessExportUnavailable>;
}
export const OwnedRecords = Context.Service<OwnedRecords>(
  'wallpaperdb.user.access-export.OwnedRecords'
);

export interface AccessExports {
  /** Exports the authenticated User's own data. Fails as a whole when any owner is unavailable.
   * Rejects with profile-erased, even when the erasure begins while the owners are read. */
  readonly export: (
    principal: ProfilePrincipal
  ) => Effect.Effect<AccessExportOutcome, AccessExportUnavailable>;
}
export const AccessExports = Context.Service<AccessExports>(
  'wallpaperdb.user.access-export.AccessExports'
);
