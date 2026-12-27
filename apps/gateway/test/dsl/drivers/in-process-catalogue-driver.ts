import { Effect, Layer, type Scope } from 'effect';
import {
  Catalogue,
  CatalogueCursors,
  CatalogueRead,
  type CatalogueUnavailable,
  type CursorValue,
  type Profile,
  type ProfileSearchBatch,
  type ProfileSearchSelection,
  type SearchBatch,
  type SearchProfiles,
  type SearchSelection,
  type SearchWallpapers,
  type Wallpaper,
  catalogueLayer,
} from '../../../src/capabilities/catalogue/index.js';
import {
  ProjectCatalogue,
  type ProjectionChange,
  ProjectionStore,
  type ProjectionUnavailable,
  projectionLayer,
} from '../../../src/capabilities/projection/index.js';
import {
  TombstoneRetention,
  TombstoneStore,
  tombstoneRetentionLayer,
} from '../../../src/capabilities/tombstones/index.js';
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
import type { ProjectionResult } from '../protocols/projection-protocol.js';
import { ControlledCatalogueStore } from './in-process-store.js';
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
  effect: Effect.Effect<
    import('../../../src/capabilities/projection/index.js').ProjectionOutcome,
    ProjectionUnavailable
  >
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

export class InProcessCatalogueDriver implements CatalogueDomainDriver {
  readonly kind = 'in-process' as const;

  constructor(
    readonly catalogue: Catalogue,
    readonly projection: ProjectCatalogue,
    readonly retention: TombstoneRetention,
    readonly store: ControlledCatalogueStore,
    readonly cursors: ControlledCursors
  ) {}

  get wallpaperSelections(): readonly SearchSelection[] {
    return this.store.selections;
  }

  get profileSelections(): readonly ProfileSearchSelection[] {
    return this.store.profileSelections;
  }

  setWallpaperSearchResult(entries: SearchBatch['entries'], total = entries.length): void {
    this.store.setWallpaperSearchResult(entries, total);
  }

  setProfileSearchResult(entries: ProfileSearchBatch['entries']): void {
    this.store.setProfileSearchResult(entries);
  }

  storeWallpaper(item: Wallpaper): void {
    this.store.storeWallpaper(item);
  }

  storeProfile(item: Profile): void {
    this.store.storeProfile(item);
  }

  simulateOutage(unavailable = true): void {
    this.store.unavailable = unavailable;
  }

  encodeCursor(values: CursorValue[]): Promise<string> {
    return Effect.runPromise(this.cursors.encode(values));
  }

  decodeCursor(cursor: string) {
    return Effect.runPromise(this.cursors.decode(cursor));
  }

  record(change: ProjectionChange): Promise<ProjectionResult> {
    return captureProjection(this.projection.record(change));
  }

  publishWallpaper(
    wallpaperId: string,
    options?: PublishWallpaperOptions
  ): Promise<ProjectionResult> {
    return this.record(buildWallpaperPublished(wallpaperId, options));
  }

  deleteWallpaper(
    wallpaperId: string,
    options?: DeleteWallpaperOptions
  ): Promise<ProjectionResult> {
    return this.record(buildWallpaperDeleted(wallpaperId, options));
  }

  announceCapabilities(
    assetId: string,
    revision = '1',
    delivery?: AssetDeliveryCapabilities | 'terminal',
    options?: EventOccurrenceOptions
  ): Promise<ProjectionResult> {
    return this.record(buildAssetCapabilitiesAnnounced(assetId, revision, delivery, options));
  }

  measureColors(
    assetId: string,
    sourceId: string,
    options?: MeasureColorsOptions
  ): Promise<ProjectionResult> {
    const base = buildAssetColorsMeasured(assetId, sourceId, options);
    return this.record(options?.descriptor ? { ...base, descriptor: options.descriptor } : base);
  }

  publishProfile(profile: Profile, options?: EventOccurrenceOptions): Promise<ProjectionResult> {
    return this.record(buildProfilePublished(profile, options));
  }

  eraseProfile(
    profileId: string,
    version: number,
    options?: EventOccurrenceOptions
  ): Promise<ProjectionResult> {
    return this.record(buildProfileDeleted(profileId, version, options));
  }

  sweepTombstones(): Promise<number> {
    return Effect.runPromise(this.retention.sweep());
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

export function createInProcessCatalogueDriverEffect(): Effect.Effect<InProcessCatalogueDriver> {
  return Effect.gen(function* () {
    const store = new ControlledCatalogueStore();
    const cursors = new ControlledCursors();
    const capabilitiesLayer = Layer.mergeAll(
      catalogueLayer(),
      projectionLayer,
      tombstoneRetentionLayer
    ).pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.succeed(CatalogueRead, store),
          Layer.succeed(CatalogueCursors, cursors),
          Layer.succeed(ProjectionStore, store),
          Layer.succeed(TombstoneStore, store)
        )
      )
    );
    const services = yield* Effect.all({
      catalogue: Catalogue,
      projection: ProjectCatalogue,
      retention: TombstoneRetention,
    }).pipe(Effect.provide(capabilitiesLayer));
    return new InProcessCatalogueDriver(
      services.catalogue,
      services.projection,
      services.retention,
      store,
      cursors
    );
  });
}

export function createInProcessCatalogueDriver(): Promise<InProcessCatalogueDriver> {
  return Effect.runPromise(createInProcessCatalogueDriverEffect());
}

export function acquireInProcessScopedDriver(): Effect.Effect<
  ScopedCatalogueDriver,
  never,
  Scope.Scope
> {
  return Effect.gen(function* () {
    const store = new ControlledCatalogueStore();
    const services = yield* Layer.build(
      Layer.merge(projectionLayer, tombstoneRetentionLayer).pipe(
        Layer.provide(
          Layer.merge(Layer.succeed(ProjectionStore, store), Layer.succeed(TombstoneStore, store))
        )
      )
    );
    const { project, retention } = yield* Effect.all({
      project: ProjectCatalogue,
      retention: TombstoneRetention,
    }).pipe(Effect.provide(services));

    return {
      record: (change) => project.record(change),
      getWallpaper: (id) => store.wallpaper(id),
      getProfile: (id) => store.profile(id),
      sweepTombstones: () => retention.sweep(),
    };
  });
}
