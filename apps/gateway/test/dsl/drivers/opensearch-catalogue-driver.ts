import { Effect, Layer, type Scope } from 'effect';
import {
  Catalogue,
  CatalogueCursors,
  CatalogueRead,
  catalogueLayer,
} from '../../../src/capabilities/catalogue/index.js';
import type { ProjectionChange } from '../../../src/capabilities/projection/index.js';
import { CatalogueServiceQueries, ControlledCursors } from '../protocols/catalogue-protocol.js';
import {
  acquireScopedOpenSearch,
  LiveOpenSearchProtocol,
} from '../protocols/opensearch-protocol.js';
import { captureProjection, type ProjectionResult } from '../protocols/projection-protocol.js';
import type { CatalogueDomainDriver, ScopedCatalogueDriver } from './types.js';

export class OpenSearchCatalogueDriver
  extends CatalogueServiceQueries
  implements CatalogueDomainDriver
{
  readonly kind = 'opensearch' as const;
  private catalogueService: Catalogue | undefined;
  readonly cursors = new ControlledCursors();

  constructor(readonly live: LiveOpenSearchProtocol = new LiveOpenSearchProtocol()) {
    super();
  }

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

  protected get catalogue(): Catalogue {
    if (!this.catalogueService) {
      throw new Error('Connect OpenSearchCatalogueDriver before running queries');
    }
    return this.catalogueService;
  }

  record(change: ProjectionChange): Promise<ProjectionResult> {
    return captureProjection(this.live.fixture.project.record(change));
  }

  sweepTombstones(): Promise<number> {
    return this.live.sweepTombstones();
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
