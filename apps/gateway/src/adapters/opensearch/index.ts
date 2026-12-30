import { Client } from '@opensearch-project/opensearch';
import { recordHistogram } from '@wallpaperdb/telemetry';
import { Cause, Context, Effect, Layer, Schedule } from 'effect';
import { BackfillStore } from '../../capabilities/backfill/index.js';
import {
  CatalogueRead,
  CatalogueUnavailable,
  type ProfileSearchSelection,
  type SearchSelection,
} from '../../capabilities/catalogue/index.js';
import {
  ProjectCatalogue,
  type ProjectionUnavailable,
  tombstoneSweepInterval,
} from '../../capabilities/projection/index.js';
import {
  type CatalogueIndices,
  catalogueIndices,
  type IndexOptions,
  openIndices,
} from './catalogue-indices.js';
import {
  getDocument,
  SearchProtocolError,
  type SearchRequest,
  SearchRequestError,
  type SearchStorage,
} from './conditional-write.js';
import {
  followsSearchCursor,
  partialWallpaperResponse,
  samePageCursors,
  toWallpaper,
  wallpaperResponse,
  wallpaperSearchResponse,
} from './documents.js';
import { searchFailure } from './failures.js';
import { type OpenSearchStartupError, startupFailure } from './indices.js';
import { readProfile, readProfileByHandle, readProfiles, readSearchProfiles } from './profiles.js';
import { CatalogueProjection } from './projection.js';
import { searchBody } from './query.js';
import { retryRejectedRead } from './rejected-reads.js';
import { measure, recordTelemetry } from './telemetry.js';

export { profilePictureHdr } from './profiles.js';
export { OpenSearchStartupError } from './indices.js';

export interface OpenSearchGatewayOptions extends IndexOptions {
  readonly url: string;
  readonly username?: string;
  readonly password?: string;
}

export interface OpenSearchGateway {
  readonly read: CatalogueRead;
  readonly project: ProjectCatalogue & {
    sweepTombstones(): Effect.Effect<number, ProjectionUnavailable>;
  };
  check(): Effect.Effect<boolean>;
}

export const OpenSearchGateway = Context.Service<OpenSearchGateway>(
  'wallpaperdb.gateway.opensearch.OpenSearchGateway'
);

class CatalogueReader implements CatalogueRead {
  constructor(
    private readonly storage: SearchStorage,
    private readonly indices: CatalogueIndices
  ) {}

  readonly wallpaper = Effect.fn('catalogue.storage.wallpaper')((id: string) =>
    read(
      'get',
      Effect.gen({ self: this }, function* () {
        const result = yield* getDocument(this.storage, this.indices.wallpapers, id);
        if (result === null) return null;
        const { userId, deleted, asset } = (yield* partialWallpaperResponse(result))._source;
        if (deleted === true || userId === undefined || asset?.deliverable !== true) return null;
        return toWallpaper((yield* wallpaperResponse(result))._source);
      })
    )
  );

  readonly profile = Effect.fn('catalogue.storage.profile')((id: string) =>
    read('get', readProfile(this.storage, this.indices, id))
  );

  readonly profileByHandle = Effect.fn('catalogue.storage.profile-by-handle')((handle: string) =>
    read('search', readProfileByHandle(this.storage, this.indices, handle))
  );

  readonly searchProfiles = Effect.fn('catalogue.storage.search-profiles')(
    (selection: ProfileSearchSelection) =>
      read('search', readSearchProfiles(this.storage, this.indices, selection))
  );

  readonly profiles = Effect.fn('catalogue.storage.profiles')((ids: string[]) =>
    read('mget', readProfiles(this.storage, this.indices, ids))
  );

  private readonly searchPage = Effect.fn('catalogue.storage.search-page')(
    (selection: SearchSelection) =>
      Effect.gen({ self: this }, function* () {
        const result = yield* this.storage.request(() =>
          this.storage.client.search({
            index: this.indices.wallpapers,
            body: searchBody(selection),
          })
        );
        return (yield* wallpaperSearchResponse(selection, this.indices.wallpapers)(result.body))
          .hits;
      })
  );

  readonly search = Effect.fn('catalogue.storage.search')((selection: SearchSelection) =>
    read(
      'search',
      Effect.gen({ self: this }, function* () {
        const hits = yield* this.searchPage(selection);
        const after = selection.searchAfter;
        const fullPage = hits.hits.length === selection.size;
        if (after || (selection.color && fullPage)) {
          const anchor = fullPage ? hits.hits.at(-1) : undefined;
          if (fullPage && !anchor)
            return yield* new SearchRequestError({
              cause: new SearchProtocolError({ message: 'Empty full search page' }),
            });
          const inverse = yield* this.searchPage({
            ...selection,
            searchAfter: anchor ? [...anchor.sort] : undefined,
            sortOrder: selection.sortOrder === 'asc' ? 'desc' : 'asc',
          });
          const expected = [...inverse.hits]
            .reverse()
            .filter((hit) => !after || followsSearchCursor(hit.sort, after, selection));
          const observed = fullPage ? hits.hits.slice(0, -1) : hits.hits;
          if (!samePageCursors(expected, observed))
            return yield* new SearchRequestError({
              cause: new SearchProtocolError({
                message: 'Incomplete or concurrently changed search page',
              }),
            });
        }
        yield* recordTelemetry(() =>
          recordHistogram('opensearch.search.results', hits.total.value, {
            'opensearch.index': this.indices.wallpapers,
          })
        );
        return {
          entries: hits.hits.map((hit) => ({
            wallpaper: toWallpaper(hit._source),
            cursor: [...hit.sort],
          })),
          total: hits.total.value,
        };
      })
    )
  );
}

function read<T, E>(
  operation: string,
  request: Effect.Effect<T, E>
): Effect.Effect<T, CatalogueUnavailable> {
  return retryRejectedRead(measure(operation, request)).pipe(
    Effect.mapError((cause) => new CatalogueUnavailable({ cause }))
  );
}

function createStorage(client: Client, active: Set<{ abort(): void }>): SearchStorage {
  const request: SearchRequest = (send) =>
    Effect.tryPromise({
      try: (signal) => {
        const pending = send();
        active.add(pending);
        const abort = () => {
          pending.abort();
        };
        signal.addEventListener('abort', abort, { once: true });
        if (signal.aborted) abort();
        return pending.finally(() => {
          signal.removeEventListener('abort', abort);
          active.delete(pending);
        });
      },
      catch: (cause) => new SearchRequestError({ cause: searchFailure(cause) }),
    });
  return { client, request };
}

export function openSearchLayer(
  options: OpenSearchGatewayOptions
): Layer.Layer<
  OpenSearchGateway | CatalogueRead | ProjectCatalogue | BackfillStore,
  OpenSearchStartupError
> {
  return Layer.effectContext(
    Effect.gen(function* () {
      const active = new Set<{ abort(): void }>();
      const client = yield* Effect.acquireRelease(
        Effect.try({
          try: () =>
            new Client({
              node: options.url,
              requestTimeout: 10_000,
              maxRetries: 0,
              ...(options.username && options.password
                ? { auth: { username: options.username, password: options.password } }
                : {}),
            }),
          catch: (cause) => startupFailure('initialize-client', cause),
        }),
        (client) =>
          Effect.gen(function* () {
            for (const request of active) request.abort();
            yield* Effect.tryPromise(() => client.close()).pipe(
              Effect.catch((error) => Effect.logError('OpenSearch shutdown failed', error))
            );
          })
      );
      const storage = createStorage(client, active);
      const indices = catalogueIndices(options);
      const backfills = yield* openIndices(storage.request, client, indices, options);
      const reader = new CatalogueReader(storage, indices);
      const projection = new CatalogueProjection(storage, indices);
      const gateway: OpenSearchGateway = {
        read: reader,
        project: projection,
        check: Effect.fn('catalogue.storage.check')(() =>
          storage
            .request(() => client.ping())
            .pipe(
              Effect.as(true),
              Effect.catch(() => Effect.succeed(false))
            )
        ),
      };
      return Context.make(OpenSearchGateway, gateway).pipe(
        Context.add(CatalogueRead, reader),
        Context.add(ProjectCatalogue, projection),
        Context.add(BackfillStore, backfills)
      );
    })
  );
}

/** Sweeps when Gateway starts and every hour after that. A failed sweep waits for the next one. */
export const tombstoneSweepLayer: Layer.Layer<never, never, OpenSearchGateway> =
  Layer.effectDiscard(
    Effect.gen(function* () {
      const { project } = yield* OpenSearchGateway;
      yield* project.sweepTombstones().pipe(
        Effect.catchCause((cause) =>
          Cause.hasInterrupts(cause)
            ? Effect.failCause(cause)
            : Effect.logError('Tombstone sweep failed', cause)
        ),
        Effect.repeat(Schedule.spaced(tombstoneSweepInterval)),
        Effect.forkScoped
      );
    })
  );
