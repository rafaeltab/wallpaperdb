import { Context, type Effect, Schema } from 'effect';
import type {
  AssetCapability,
  ColorDescriptor,
  OutputLimits,
  Profile,
} from '../catalogue/index.js';

export interface Occurrence {
  readonly source: string;
  readonly id: string;
  /** Canonical UTC instant: preserve fractional precision, pad to three places, trim further trailing zeros. */
  readonly occurredAt: string;
}

interface ColorProvenance {
  readonly referenceCommit: string;
  readonly anchorsSha256: string;
  readonly originalSha256: string;
}

/** Everything an Asset can deliver at one revision. A terminal snapshot delivers nothing, forever. */
export interface AssetSnapshot {
  readonly assetId: string;
  /** Rises per Asset, possibly beyond the safe integers of JavaScript. */
  readonly revision: string;
  readonly terminal: boolean;
  readonly nativeCoverage: ReadonlyArray<{ readonly width: number; readonly height: number }>;
  readonly limits: readonly OutputLimits[];
  readonly capabilities: ReadonlyArray<
    Omit<AssetCapability, 'coverage'> & {
      readonly coverage: ReadonlyArray<{
        readonly nativeIndex: number;
        readonly limitsIndex: number | null;
      }>;
    }
  >;
}

export type ProjectionChange =
  | {
      /** Measurement of an Asset's first Default Source. The Wallpaper may still be unknown. */
      readonly _tag: 'AssetColorsMeasured';
      readonly occurrence: Occurrence;
      readonly assetId: string;
      readonly sourceId: string;
      /** Rises per Asset, starting at 1. */
      readonly revision: number;
      readonly descriptor: ColorDescriptor;
      readonly provenance: ColorProvenance;
    }
  | {
      /** Names the contributor, the Asset, and the Source whose colors represent the Wallpaper. */
      readonly _tag: 'WallpaperPublished';
      readonly occurrence: Occurrence;
      readonly wallpaperId: string;
      /** Rises per Wallpaper, starting at 1. */
      readonly version: number;
      readonly profileId: string;
      readonly assetId: string;
      readonly sourceId: string;
    }
  | {
      /** The Wallpaper may still be unknown. */
      readonly _tag: 'AssetCapabilitiesAnnounced';
      readonly occurrence: Occurrence;
      readonly snapshot: AssetSnapshot;
    }
  | {
      readonly _tag: 'WallpaperDeleted';
      readonly occurrence: Occurrence;
      readonly wallpaperId: string;
      readonly assetId: string;
    }
  | {
      readonly _tag: 'ProfilePublished';
      readonly occurrence: Occurrence;
      readonly profile: Profile;
    }
  | {
      readonly _tag: 'ProfileDeleted';
      readonly occurrence: Occurrence;
      readonly profileId: string;
      readonly version: number;
    };

export class ProjectionUnavailable extends Schema.TaggedError<ProjectionUnavailable>()(
  'ProjectionUnavailable',
  { cause: Schema.Defect() }
) {}

export type ProjectionWrite =
  | { readonly _tag: 'Applied' }
  | { readonly _tag: 'Unchanged' }
  | { readonly _tag: 'Rejected' };

/** Each target mutation is atomic. A complete compatible utility bank and its readiness
 * marker commit together with the measurement snapshot. Metadata updates preserve the
 * entire bank, including values unavailable in stored source. Replays never reset
 * enrichment; enrichment before upload is durable but invisible to Catalogue readers.
 * Colors converge by precise occurrence time and identity. A wallpaper
 * deletion replaces everything stored about it with a tombstone, also when nothing was
 * stored yet, and no change replaces that tombstone. Profile
 * snapshots only advance version. A Profile deletion counts as a version: no read
 * returns the deleted Profile, and until its tombstone is swept only a later version
 * replaces it. Asset colors reach a Wallpaper once both name the same Asset and Source,
 * in either order. A published Wallpaper and its Asset's snapshot also meet in either
 * order. The publication, the snapshot, and the Asset colors each have a version from
 * their own owner. Only a higher version replaces one of them, as a whole and without
 * touching the others; an equal version changes nothing, but completes an interrupted
 * join. Facts stored without a version count as the first version.
 * A terminal snapshot removes the Wallpaper with its contributor, and no later change
 * restores it. A Wallpaper deletion and a terminal snapshot each end the Asset: they remove
 * its stored colors, and no later or concurrent change stores them again. Reads see completed
 * writes. Independent target documents and the broker acknowledgement do not share a
 * transaction. */
export interface ProjectionStore {
  apply(change: ProjectionChange): Effect.Effect<ProjectionWrite, ProjectionUnavailable>;
}

export const ProjectionStore = Context.Service<ProjectionStore>(
  'wallpaperdb.gateway.projection.ProjectionStore'
);

export type ProjectionOutcome =
  | { readonly _tag: 'Completed' }
  | { readonly _tag: 'Ignored' }
  | {
      readonly _tag: 'Rejected';
      readonly reason: 'incompatible-color-measurements' | 'invalid-projection';
    };

export interface ProjectCatalogue {
  record(change: ProjectionChange): Effect.Effect<ProjectionOutcome, ProjectionUnavailable>;
}

export const ProjectCatalogue = Context.Service<ProjectCatalogue>(
  'wallpaperdb.gateway.projection.ProjectCatalogue'
);
