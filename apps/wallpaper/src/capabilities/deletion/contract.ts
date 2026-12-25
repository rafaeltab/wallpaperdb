import { Context, Data, type Effect } from 'effect';
import type {
  AssetDeletion,
  Creator,
  DeletedWallpaper,
  LiveWallpaper,
  WorkflowTrace,
} from '../creation/index.js';

export class DeletionFailure extends Data.TaggedError('DeletionFailure')<{
  readonly operation: string;
  readonly cause: unknown;
}> {}

export interface WallpaperDeletion {
  readonly wallpaperId: string;
  readonly assetId: string;
  readonly version: number;
}
export interface Removal {
  readonly wallpaper: DeletedWallpaper;
  /** Absent while no Asset is confirmed. */
  readonly assetDeletion?: AssetDeletion;
  /** Present only for a published Wallpaper. */
  readonly announcement?: WallpaperDeletion;
}
/** Must be pure. */
type Remove = (wallpaper: LiveWallpaper) => Removal;

export interface EraseContributor {
  readonly commandId: string;
  readonly contributorId: string;
  readonly occurrence: { readonly id: string; readonly source: string } & WorkflowTrace;
}

export interface ErasureResult {
  readonly commandId: string;
  readonly deletedWallpapers: number;
  readonly completedAt: Date;
  readonly occurrence: EraseContributor['occurrence'];
  readonly leasedUntil: Date;
}

/** Applying a removal replaces the Wallpaper with its tombstone, deletes everything else stored
 * about it, including messages not sent yet, and queues the removal's messages, all in one
 * transaction. */
export interface DeletionStorePort {
  readonly remove: (
    wallpaperId: string,
    remove: Remove
  ) => Effect.Effect<'deleted' | 'already-deleted' | 'unavailable', DeletionFailure>;
  /** Refuses new Wallpapers of the contributor from now on. Every creation that got through
   * earlier is visible to removeNext. Repeating a command changes nothing. conflict: the command
   * ID already names another contributor. */
  readonly fence: (
    contributor: Creator,
    command: EraseContributor
  ) => Effect.Effect<'fenced' | 'conflict', DeletionFailure>;
  /** Removes at most limit Wallpapers and adds them to the erasure's count. Returns how many it
   * removed. Zero means none are left. */
  readonly removeNext: (
    commandId: string,
    remove: Remove,
    limit: number
  ) => Effect.Effect<number, DeletionFailure>;
  /** Queues the result. Only the first call sets the completion time and expiry. */
  readonly complete: (
    commandId: string,
    completedAt: Date,
    expiresAt: Date
  ) => Effect.Effect<void, DeletionFailure>;
  /** Leases a queued result until leasedUntil. A crashed sender's lease lapses. */
  readonly claimResult: (
    now: Date,
    leasedUntil: Date
  ) => Effect.Effect<ErasureResult | null, DeletionFailure>;
  /** Keeps the result queued when a repeated command asked for it again after the claim. */
  readonly resultSent: (result: ErasureResult) => Effect.Effect<void, DeletionFailure>;
  /** The Assets of every deleted Wallpaper. */
  readonly deletedAssets: () => Effect.Effect<readonly string[], DeletionFailure>;
  /** Removes the fences that expired at or before now. An unfinished erasure has no expiry. */
  readonly removeExpired: (now: Date) => Effect.Effect<void, DeletionFailure>;
}
export class DeletionStore extends Context.Service<DeletionStore, DeletionStorePort>()(
  'wallpaperdb.wallpaper.deletion.DeletionStore'
) {}

export interface DeletionPort {
  /** For trusted callers: it doesn't check who asks. */
  readonly deleteWallpaper: (
    wallpaperId: string
  ) => Effect.Effect<'deleted' | 'already-deleted' | 'unavailable', DeletionFailure>;
  /** conflict: the command ID already names another contributor. */
  readonly eraseContributor: (
    command: EraseContributor
  ) => Effect.Effect<'erased' | 'conflict', DeletionFailure>;
  /** After a restore, other services may still hold data of these Assets, even where Asset itself
   * brought them back. */
  readonly deletedAssets: () => Effect.Effect<readonly string[], DeletionFailure>;
  readonly removeExpiredErasures: () => Effect.Effect<void, DeletionFailure>;
}
export class Deletion extends Context.Service<Deletion, DeletionPort>()(
  'wallpaperdb.wallpaper.deletion.Deletion'
) {}

export class ErasureHealth extends Context.Service<
  ErasureHealth,
  { readonly check: () => Effect.Effect<boolean> }
>()('wallpaperdb.wallpaper.deletion.ErasureHealth') {}
