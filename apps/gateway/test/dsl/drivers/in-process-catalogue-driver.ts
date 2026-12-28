import { Effect, Layer, type Scope } from 'effect';
import {
  Catalogue,
  CatalogueCursors,
  CatalogueRead,
  type CursorValue,
  type Profile,
  type ProfileSearchBatch,
  type ProfileSearchSelection,
  type SearchBatch,
  type SearchSelection,
  type Wallpaper,
  catalogueLayer,
} from '../../../src/capabilities/catalogue/index.js';
import {
  ProjectCatalogue,
  type ProjectionChange,
  ProjectionStore,
  projectionLayer,
} from '../../../src/capabilities/projection/index.js';
import {
  TombstoneRetention,
  TombstoneStore,
  tombstoneRetentionLayer,
} from '../../../src/capabilities/tombstones/index.js';
import { CatalogueServiceQueries, ControlledCursors } from '../protocols/catalogue-protocol.js';
import { ControlledCatalogueStore } from '../protocols/controlled-catalogue.js';
import { captureProjection, type ProjectionResult } from '../protocols/projection-protocol.js';
import type { CatalogueDomainDriver, ScopedCatalogueDriver } from './types.js';

export class InProcessCatalogueDriver
  extends CatalogueServiceQueries
  implements CatalogueDomainDriver
{
  readonly kind = 'in-process' as const;

  constructor(
    readonly catalogue: Catalogue,
    readonly projection: ProjectCatalogue,
    readonly retention: TombstoneRetention,
    readonly store: ControlledCatalogueStore,
    readonly cursors: ControlledCursors
  ) {
    super();
  }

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

  sweepTombstones(): Promise<number> {
    return Effect.runPromise(this.retention.sweep());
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
