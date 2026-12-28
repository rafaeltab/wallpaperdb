import { Effect } from 'effect';
import type { OpenSearchGateway } from '../../../src/adapters/opensearch/index.js';
import type {
  CatalogueRead,
  ProfileSearchSelection,
  SearchSelection,
} from '../../../src/capabilities/catalogue/index.js';
import type {
  ProjectCatalogue,
  ProjectionChange,
} from '../../../src/capabilities/projection/index.js';

export interface CallOptions {
  /** Interrupts the call, which then rejects once its cleanup is done. */
  readonly signal?: AbortSignal;
}

/** Each call starts at once, and rejects with the typed failure itself. */
abstract class CatalogueReadClient {
  abstract get read(): CatalogueRead;

  readWallpaper(id: string, options?: CallOptions) {
    return Effect.runPromise(this.read.wallpaper(id), options);
  }

  searchWallpapers(selection: Partial<SearchSelection> = {}) {
    return Effect.runPromise(this.read.search({ size: 10, sortOrder: 'asc', ...selection }));
  }

  readProfile(id: string) {
    return Effect.runPromise(this.read.profile(id));
  }

  readProfileByHandle(handle: string) {
    return Effect.runPromise(this.read.profileByHandle(handle));
  }

  readProfiles(ids: string[]) {
    return Effect.runPromise(this.read.profiles(ids));
  }

  searchProfiles(query: string, selection: Partial<ProfileSearchSelection> = {}) {
    return Effect.runPromise(this.read.searchProfiles({ query, size: 50, ...selection }));
  }
}

export class SearchAdapterClient extends CatalogueReadClient {
  constructor(readonly adapter: OpenSearchGateway) {
    super();
  }

  get read() {
    return this.adapter.read;
  }

  isHealthy() {
    return Effect.runPromise(this.adapter.check());
  }

  apply(change: ProjectionChange) {
    return Effect.runPromise(this.adapter.projectionStore.apply(change));
  }
}

export interface ProjectedStore {
  readonly read: CatalogueRead;
  readonly project: ProjectCatalogue;
}

export class ProjectedStoreClient extends CatalogueReadClient {
  /** Asks for the store on every call, so that a client can exist before its store connects. */
  constructor(private readonly store: () => ProjectedStore) {
    super();
  }

  get read() {
    return this.store().read;
  }

  get project() {
    return this.store().project;
  }

  record(change: ProjectionChange, options?: CallOptions) {
    return Effect.runPromise(this.project.record(change), options);
  }
}
