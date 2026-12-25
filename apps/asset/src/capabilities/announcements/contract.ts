import { Context, Data, type Effect } from 'effect';
import type { CapabilitySnapshot } from '../inspection/index.js';
import type { CommandContext } from '../lifecycle/index.js';

export class AnnouncementFailure extends Data.TaggedError('AnnouncementFailure')<{
  readonly operation: string;
  readonly cause: unknown;
}> {}

/** One complete snapshot at one delivery revision. `id` names the occurrence and stays the same
 * through every retry; the revision orders the snapshots of one Asset. */
export interface CapabilityAnnouncement {
  readonly id: string;
  readonly applicationId: string;
  readonly snapshot: CapabilitySnapshot;
  readonly announcedAt: string;
  readonly context?: CommandContext;
}
/** An announcement that can never be published as it is. `notificationId` changes on recovery. */
export interface AnnouncementAlert {
  readonly id: string;
  readonly assetId: string;
  readonly applicationId: string;
  readonly notificationId: string;
  readonly context?: CommandContext;
}
/** Announcements commit with the change they describe and are never edited afterwards. */
export interface AnnouncementOutboxPort {
  /** The oldest unpublished announcement of each Asset, so none overtakes an earlier one.
   * Publication is at least once. */
  readonly pending: (
    limit: number
  ) => Effect.Effect<readonly CapabilityAnnouncement[], AnnouncementFailure>;
  readonly published: (id: string) => Effect.Effect<void, AnnouncementFailure>;
  /** Sets an unpublishable announcement aside until an operator recovers it. */
  readonly quarantine: (id: string) => Effect.Effect<void, AnnouncementFailure>;
  /** Unnotified quarantines, those of the given applications first. */
  readonly pendingAlerts: (
    applicationIds: readonly string[],
    limit: number
  ) => Effect.Effect<readonly AnnouncementAlert[], AnnouncementFailure>;
  readonly alerted: (alert: AnnouncementAlert) => Effect.Effect<void, AnnouncementFailure>;
  /** Makes a quarantined announcement publishable again, unchanged. A newer snapshot of the same
   * Asset replaces it, so then it stays quarantined. */
  readonly recover: (id: string) => Effect.Effect<boolean, AnnouncementFailure>;
}
export class AnnouncementOutbox extends Context.Service<
  AnnouncementOutbox,
  AnnouncementOutboxPort
>()('wallpaperdb.asset.announcements.AnnouncementOutbox') {}
