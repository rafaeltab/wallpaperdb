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

/**
 * Runs a call at once, and rejects with its typed failure itself. A defect is wrapped, so that it
 * can't pass for a declared failure.
 */
function settle<A, E>(call: Effect.Effect<A, E>, options?: CallOptions): Promise<A> {
  return Effect.runPromise(
    call.pipe(
      Effect.catchDefect((defect) =>
        Effect.die(new Error('The search adapter died', { cause: defect }))
      )
    ),
    options
  );
}

abstract class CatalogueReadClient {
  abstract get read(): CatalogueRead;

  readWallpaper(id: string, options?: CallOptions) {
    return settle(this.read.wallpaper(id), options);
  }

  searchWallpapers(selection: Partial<SearchSelection> = {}) {
    return settle(this.read.search({ size: 10, sortOrder: 'asc', ...selection }));
  }

  readProfile(id: string) {
    return settle(this.read.profile(id));
  }

  readProfileByHandle(handle: string) {
    return settle(this.read.profileByHandle(handle));
  }

  readProfiles(ids: string[]) {
    return settle(this.read.profiles(ids));
  }

  searchProfiles(query: string, selection: Partial<ProfileSearchSelection> = {}) {
    return settle(this.read.searchProfiles({ query, size: 50, ...selection }));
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
    return settle(this.adapter.check());
  }

  apply(change: ProjectionChange) {
    return settle(this.adapter.projectionStore.apply(change));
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
    return settle(this.project.record(change), options);
  }
}
