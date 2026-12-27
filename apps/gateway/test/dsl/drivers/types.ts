import type { Effect } from 'effect';
import type {
  ColorDescriptor,
  Profile,
  ProfileSearchOutcome,
  SearchOutcome,
  SearchProfiles,
  SearchWallpapers,
  Wallpaper,
} from '../../../src/capabilities/catalogue/index.js';
import type {
  ProjectionChange,
  ProjectionOutcome,
} from '../../../src/capabilities/projection/index.js';
import type { AssetDeliveryCapabilities } from '../domain/assets.js';
import type { CatalogueReadinessState } from '../protocols/availability-protocol.js';
import type { CatalogueOutcome, ProfileByHandleLookup } from '../protocols/catalogue-protocol.js';
import type { ProjectionResult } from '../protocols/projection-protocol.js';

export interface EventOccurrenceOptions {
  readonly occurredAt?: string;
  readonly eventId?: string;
  readonly source?: string;
}

export interface PublishWallpaperOptions extends EventOccurrenceOptions {
  readonly profileId?: string;
  readonly assetId?: string;
  readonly sourceId?: string;
  readonly version?: number;
}

export interface DeleteWallpaperOptions extends EventOccurrenceOptions {
  readonly assetId?: string;
  readonly version?: number;
}

export interface MeasureColorsOptions extends EventOccurrenceOptions {
  readonly name?: string;
  readonly revision?: number;
  readonly descriptor?: ColorDescriptor;
}

export interface CatalogueProjectionDriver {
  record(change: ProjectionChange): Promise<ProjectionResult>;
  publishWallpaper(
    wallpaperId: string,
    options?: PublishWallpaperOptions
  ): Promise<ProjectionResult>;
  deleteWallpaper(wallpaperId: string, options?: DeleteWallpaperOptions): Promise<ProjectionResult>;
  announceCapabilities(
    assetId: string,
    revision?: string,
    delivery?: AssetDeliveryCapabilities | 'terminal',
    options?: EventOccurrenceOptions
  ): Promise<ProjectionResult>;
  measureColors(
    assetId: string,
    sourceId: string,
    options?: MeasureColorsOptions
  ): Promise<ProjectionResult>;
  publishProfile(profile: Profile, options?: EventOccurrenceOptions): Promise<ProjectionResult>;
  eraseProfile(
    profileId: string,
    version: number,
    options?: EventOccurrenceOptions
  ): Promise<ProjectionResult>;
  sweepTombstones(): Promise<number>;
}

export interface CatalogueQueryDriver {
  getWallpaper(id: string): Promise<CatalogueOutcome<Wallpaper | null>>;
  browseWallpapers(query?: SearchWallpapers): Promise<CatalogueOutcome<SearchOutcome>>;
  getProfile(id: string): Promise<CatalogueOutcome<Profile | null>>;
  getProfileByHandle(handle: string): Promise<CatalogueOutcome<ProfileByHandleLookup>>;
  getProfiles(ids: string[]): Promise<CatalogueOutcome<Array<Profile | null>>>;
  searchProfiles(query: SearchProfiles): Promise<CatalogueOutcome<ProfileSearchOutcome>>;
}

export type CatalogueDriverKind = 'in-process' | 'graphql' | 'opensearch' | 'real-stack';

export interface CatalogueDomainDriver extends CatalogueProjectionDriver, CatalogueQueryDriver {
  readonly kind: CatalogueDriverKind;
  close?(): Promise<void>;
}

export interface ScopedCatalogueDriver {
  readonly record: (change: ProjectionChange) => Effect.Effect<ProjectionOutcome, unknown>;
  readonly getWallpaper: (id: string) => Effect.Effect<Wallpaper | null, unknown>;
  readonly getProfile: (id: string) => Effect.Effect<Profile | null, unknown>;
  readonly sweepTombstones: () => Effect.Effect<number, unknown>;
}

export interface AvailabilityHealthSnapshot {
  readonly status: 'healthy' | 'degraded' | 'unhealthy' | 'shutting_down';
  readonly checks: Readonly<Record<string, boolean>>;
  readonly timestamp: string;
  readonly totalDurationMs?: number;
}

export interface AvailabilityReadySnapshot {
  readonly ready: boolean;
  readonly reason?: string;
  readonly timestamp: string;
}

export interface AvailabilityDriver {
  readonly kind: 'in-process' | 'http';
  checkHealth(): Promise<AvailabilityHealthSnapshot>;
  checkReady(): Promise<AvailabilityReadySnapshot>;
  markInitialized(): void;
  beginShutdown(): void;
  close(): Promise<void>;
}

export type BackfillStartOutcome = 'Started' | 'AlreadyRunning' | 'UnknownSource';

export interface BackfillOperatorStatus {
  readonly catalogue: CatalogueReadinessState;
  readonly backfills: ReadonlyArray<{
    readonly source: string;
    readonly required: boolean;
    readonly state: 'not-started' | 'running' | 'completed' | 'failed';
  }>;
}

export interface BackfillOperatorDriver {
  readonly kind: 'in-process' | 'http';
  status(): Promise<BackfillOperatorStatus>;
  start(source: string): Promise<BackfillStartOutcome>;
  close(): Promise<void>;
}

export type AdmissionDecision = 'Allowed' | 'Limited';

export interface AdmissionDriver {
  readonly kind: 'in-process' | 'http';
  admitValid(visitor: string): Promise<AdmissionDecision>;
  admitInvalid(visitor: string): Promise<AdmissionDecision>;
  close(): Promise<void>;
}
