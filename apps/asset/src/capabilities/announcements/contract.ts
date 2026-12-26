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

/** Announces the Assets whose announced capabilities this process's processing support changed.
 * Every Asset records the support it was last compared with, so work resumes where it stopped. */
export interface ReannouncementPort {
  /** Makes this process's support the announced one. Processes with another support then leave
   * the announcements of their changes to it. */
  readonly start: Effect.Effect<void, AnnouncementFailure>;
  /** Compares at most `limit` Assets with their current state and announces the changed ones.
   * Returns how many it compared: none while the rest is up to date or changing right now, many
   * announcements wait for publication, or another support is the announced one. */
  readonly advance: (limit: number) => Effect.Effect<number, AnnouncementFailure>;
  /** Whether every Asset has been compared with this process's support, while that is the
   * announced one. */
  readonly finished: Effect.Effect<boolean, AnnouncementFailure>;
}
export class Reannouncement extends Context.Service<Reannouncement, ReannouncementPort>()(
  'wallpaperdb.asset.announcements.Reannouncement'
) {}

export interface AnnouncedSnapshot {
  readonly snapshot: CapabilitySnapshot;
  /** The time its announcement carries. */
  readonly announcedAt: string;
}
/** Reads what projections were last told about each Asset. */
export interface AnnouncedCapabilitiesPort {
  /** The newest announced snapshot of at most `limit` Assets, in a stable ID order after the Asset
   * `after`. Each comes from one consistent state. Deleted Assets are included with
   * their terminal snapshot. An Asset that was never announced is left out. */
  readonly list: (page: {
    readonly after: string | undefined;
    readonly limit: number;
  }) => Effect.Effect<readonly AnnouncedSnapshot[], AnnouncementFailure>;
}
export class AnnouncedCapabilities extends Context.Service<
  AnnouncedCapabilities,
  AnnouncedCapabilitiesPort
>()('wallpaperdb.asset.announcements.AnnouncedCapabilities') {}
