import { Effect, Layer, type Scope } from 'effect';
import {
  Catalogue,
  CatalogueCursors,
  CatalogueRead,
  type CatalogueUnavailable,
  type Profile,
  type SearchProfiles,
  type SearchWallpapers,
  catalogueLayer,
} from '../../../src/capabilities/catalogue/index.js';
import type {
  ProjectionChange,
  ProjectionOutcome,
  ProjectionUnavailable,
} from '../../../src/capabilities/projection/index.js';
import type { AssetDeliveryCapabilities } from '../domain/assets.js';
import {
  buildAssetCapabilitiesAnnounced,
  buildAssetColorsMeasured,
  buildProfileDeleted,
  buildProfilePublished,
  buildWallpaperDeleted,
  buildWallpaperPublished,
} from '../domain/events.js';
import { type CatalogueOutcome, ControlledCursors } from '../protocols/catalogue-protocol.js';
import {
  acquireScopedOpenSearch,
  LiveOpenSearchProtocol,
} from '../protocols/opensearch-protocol.js';
import type { ProjectionResult } from '../protocols/projection-protocol.js';
import type {
  CatalogueDomainDriver,
  DeleteWallpaperOptions,
  EventOccurrenceOptions,
  MeasureColorsOptions,
  PublishWallpaperOptions,
  ScopedCatalogueDriver,
} from './types.js';

function captureCatalogue<A>(
  effect: Effect.Effect<A, CatalogueUnavailable>
): Promise<CatalogueOutcome<A>> {
  return Effect.runPromise(
    effect.pipe(
      Effect.map((value): CatalogueOutcome<A> => ({ _tag: 'Ok', value })),
      Effect.catchTag('CatalogueUnavailable', (error) =>
        Effect.succeed<CatalogueOutcome<A>>({ _tag: 'Unavailable', cause: error.cause })
      )
    )
  );
}

function captureProjection(
  effect: Effect.Effect<ProjectionOutcome, ProjectionUnavailable>
): Promise<ProjectionResult> {
  return Effect.runPromise(
    effect.pipe(
      Effect.map((outcome): ProjectionResult => ({ _tag: 'Ok', outcome })),
      Effect.catchTag('ProjectionUnavailable', (error) =>
        Effect.succeed<ProjectionResult>({ _tag: 'Unavailable', error })
      )
    )
  );
}

/**
 * Swappable CatalogueDomainDriver backed by live OpenSearch indices wired through the
 * real Catalogue, Projection, and TombstoneRetention capabilities.
 */
export class OpenSearchCatalogueDriver implements CatalogueDomainDriver {
  readonly kind = 'opensearch' as const;
  private catalogueService: Catalogue | undefined;
  readonly cursors = new ControlledCursors();

  constructor(readonly live: LiveOpenSearchProtocol = new LiveOpenSearchProtocol()) {}

  async connect(): Promise<void> {
    await this.live.connect();
    const layer = catalogueLayer().pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.succeed(CatalogueRead, this.live.fixture.adapter.read),
          Layer.succeed(CatalogueCursors, this.cursors)
        )
      )
    );
    this.catalogueService = await Effect.runPromise(
      Effect.service(Catalogue).pipe(Effect.provide(layer))
    );
  }

  async close(): Promise<void> {
    this.catalogueService = undefined;
    await this.live.disconnect();
  }

  private get catalogue(): Catalogue {
    if (!this.catalogueService) {
      throw new Error('Connect OpenSearchCatalogueDriver before running queries');
    }
    return this.catalogueService;
  }

  record(change: ProjectionChange): Promise<ProjectionResult> {
    return captureProjection(this.live.fixture.project.record(change));
  }

  publishWallpaper(wallpaperId: string, options?: PublishWallpaperOptions) {
    return this.record(buildWallpaperPublished(wallpaperId, options));
  }

  deleteWallpaper(wallpaperId: string, options?: DeleteWallpaperOptions) {
    return this.record(buildWallpaperDeleted(wallpaperId, options));
  }

  announceCapabilities(
    assetId: string,
    revision = '1',
    delivery?: AssetDeliveryCapabilities | 'terminal',
    options?: EventOccurrenceOptions
  ) {
    return this.record(buildAssetCapabilitiesAnnounced(assetId, revision, delivery, options));
  }

  measureColors(assetId: string, sourceId: string, options?: MeasureColorsOptions) {
    const base = buildAssetColorsMeasured(assetId, sourceId, options);
    return this.record(options?.descriptor ? { ...base, descriptor: options.descriptor } : base);
  }

  publishProfile(profile: Profile, options?: EventOccurrenceOptions) {
    return this.record(buildProfilePublished(profile, options));
  }

  eraseProfile(profileId: string, version: number, options?: EventOccurrenceOptions) {
    return this.record(buildProfileDeleted(profileId, version, options));
  }

  sweepTombstones(): Promise<number> {
    return this.live.sweepTombstones();
  }

  getWallpaper(id: string) {
    return captureCatalogue(this.catalogue.wallpaper(id));
  }

  browseWallpapers(query: SearchWallpapers = {}) {
    return captureCatalogue(this.catalogue.search(query));
  }

  getProfile(id: string) {
    return captureCatalogue(this.catalogue.profile(id));
  }

  getProfileByHandle(handle: string) {
    return captureCatalogue(this.catalogue.profileByHandle(handle));
  }

  getProfiles(ids: string[]) {
    return captureCatalogue(this.catalogue.profiles(ids));
  }

  searchProfiles(query: SearchProfiles) {
    return captureCatalogue(this.catalogue.searchProfiles(query));
  }
}

export function acquireOpenSearchScopedDriver(): Effect.Effect<
  ScopedCatalogueDriver,
  never,
  Scope.Scope
> {
  return acquireScopedOpenSearch().pipe(
    Effect.map((scoped) => ({
      record: (change) => scoped.project.record(change),
      getWallpaper: (id) => scoped.adapter.read.wallpaper(id),
      getProfile: (id) => scoped.adapter.read.profile(id),
      sweepTombstones: () => scoped.retention.sweep(),
    }))
  );
}
