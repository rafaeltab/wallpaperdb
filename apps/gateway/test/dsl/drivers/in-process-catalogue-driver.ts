import { Effect, Layer, type Scope } from 'effect';
import {
  Catalogue,
  CatalogueCursors,
  CatalogueRead,
  type CursorValue,
  catalogueLayer,
  type Profile,
  type ProfileSearchBatch,
  type ProfileSearchSelection,
  type SearchBatch,
  type SearchSelection,
  type Wallpaper,
} from '../../../src/capabilities/catalogue/index.js';
import type {
  ProjectCatalogue,
  ProjectionChange,
} from '../../../src/capabilities/projection/index.js';
import {
  CatalogueServiceQueries,
  ControlledCursors,
  captureProjection,
  type ProjectionResult,
} from '../protocols/catalogue-protocol.js';
import { ControlledCatalogueStore } from '../protocols/controlled-catalogue.js';
import type { CatalogueDomainDriver, ScopedCatalogueDriver } from './types.js';

export class InProcessCatalogueDriver
  extends CatalogueServiceQueries
  implements CatalogueDomainDriver
{
  readonly kind = 'in-process' as const;

  constructor(
    readonly catalogue: Catalogue,
    readonly store: ControlledCatalogueStore,
    readonly cursors: ControlledCursors
  ) {
    super();
  }

  get projection(): ProjectCatalogue {
    return this.store;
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
    return captureProjection(this.store.record(change));
  }

  sweepTombstones(): Promise<number> {
    return Effect.runPromise(this.store.sweepTombstones());
  }
}

export function createInProcessCatalogueDriverEffect(): Effect.Effect<InProcessCatalogueDriver> {
  return Effect.gen(function* () {
    const store = new ControlledCatalogueStore();
    const cursors = new ControlledCursors();
    const catalogue = yield* Catalogue.pipe(
      Effect.provide(
        catalogueLayer().pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.succeed(CatalogueRead, store),
              Layer.succeed(CatalogueCursors, cursors)
            )
          )
        )
      )
    );
    return new InProcessCatalogueDriver(catalogue, store, cursors);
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
  return Effect.sync(() => {
    const store = new ControlledCatalogueStore();
    return {
      record: (change) => store.record(change),
      getWallpaper: (id) => store.wallpaper(id),
      getProfile: (id) => store.profile(id),
      sweepTombstones: () => store.sweepTombstones(),
    };
  });
}
