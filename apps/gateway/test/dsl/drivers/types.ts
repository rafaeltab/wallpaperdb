import type { Effect } from 'effect';
import type {
  Profile,
  SearchOutcome,
  SearchProfiles,
  SearchWallpapers,
  Wallpaper,
} from '../../../src/capabilities/catalogue/index.js';
import type {
  ProjectionChange,
  ProjectionOutcome,
} from '../../../src/capabilities/projection/index.js';
import type { CatalogueReadinessState } from '../protocols/availability-protocol.js';
import type {
  CatalogueOutcome,
  ObservedProfile,
  ProfileByHandleLookup,
  ProfileSearchResult,
  WallpaperWithProfile,
  WriteResult,
} from '../protocols/catalogue-protocol.js';

export interface CatalogueQueryDriver {
  getWallpaper(id: string): Promise<CatalogueOutcome<Wallpaper | null>>;
  browseWallpapers(query?: SearchWallpapers): Promise<CatalogueOutcome<SearchOutcome>>;
  browseWallpapersWithProfiles(
    query?: Omit<SearchWallpapers, 'after' | 'before' | 'last'>
  ): Promise<CatalogueOutcome<WallpaperWithProfile[]>>;
  getProfile(id: string): Promise<CatalogueOutcome<ObservedProfile | null>>;
  getProfileByHandle(handle: string): Promise<CatalogueOutcome<ProfileByHandleLookup>>;
  getProfiles(ids: string[]): Promise<CatalogueOutcome<Array<ObservedProfile | null>>>;
  searchProfiles(query: SearchProfiles): Promise<CatalogueOutcome<ProfileSearchResult>>;
}

export type CatalogueDriverKind = 'in-process' | 'graphql' | 'opensearch' | 'real-stack';

export interface CatalogueDomainDriver extends CatalogueQueryDriver {
  readonly kind: CatalogueDriverKind;
  record(change: ProjectionChange): Promise<WriteResult>;
  sweepTombstones(): Promise<number>;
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
