import { Client } from '@opensearch-project/opensearch';
import { recordCounter, recordHistogram } from '@wallpaperdb/telemetry';
import { Clock, Context, DateTime, Effect, Exit, Layer, type Schema } from 'effect';
import {
  CatalogueRead,
  CatalogueUnavailable,
  type ProfileSearchSelection,
  type SearchSelection,
  type CursorValue,
} from '../../capabilities/catalogue/index.js';
import {
  type ProjectionChange,
  ProjectionStore,
  ProjectionUnavailable,
  type ProjectionWrite,
} from '../../capabilities/projection/index.js';
import {
  assetCapabilitiesIndexMapping,
  assetEnded,
  joinAsset,
  readPictureHdrs,
  withPictureHdr,
} from './asset-capabilities.js';
import { assetColorsIndexMapping, joinAssetColors } from './asset-colors.js';
import {
  getDocument,
  SearchProtocolError,
  SearchRequestError,
  writeConditionally,
} from './conditional-write.js';
import {
  followsSearchCursor,
  partialWallpaperResponse,
  profileBatchResponse,
  profileDiscoveryResponse,
  profileResponse,
  profileSearchResponse,
  storageError,
  toWallpaper,
  updateResponse,
  wallpaperResponse,
  wallpaperSearchResponse,
} from './documents.js';
import { ensureIndex, type OpenSearchStartupError, startupFailure } from './indices.js';
import { profilesIndexMapping, wallpapersIndexMapping } from './mappings.js';
import { aliasClaimSearch, profileSearchBody } from './profiles.js';
import { searchBody } from './query.js';
import { profileUpdate } from './scripts.js';
import {
  completeWallpaper,
  endedWallpaper,
  nextWallpaper,
  storedWallpaperResponse,
  type StoredWallpaper,
  type WallpaperChange,
} from './wallpaper-projection.js';

function samePageCursors(
  expected: readonly { readonly sort: readonly CursorValue[] }[],
  observed: readonly { readonly sort: readonly CursorValue[] }[]
): boolean {
  return (
    expected.length === observed.length &&
    expected.every((hit, position) =>
      hit.sort.every((value, component) => value === observed[position]?.sort[component])
    )
  );
}

export { profilePictureHdr } from './asset-capabilities.js';
export interface OpenSearchGatewayOptions {
  readonly url: string;
  readonly username?: string;
  readonly password?: string;
  readonly wallpaperIndex?: string;
  readonly profileIndex?: string;
  readonly assetColorsIndex?: string;
  readonly assetCapabilitiesIndex?: string;
}
export interface OpenSearchGateway {
  readonly read: CatalogueRead;
  readonly projectionStore: ProjectionStore;
  check(): Effect.Effect<boolean>;
}
export const OpenSearchGateway = Context.Service<OpenSearchGateway>(
  'wallpaperdb.gateway.opensearch.OpenSearchGateway'
);
class SearchProjection implements CatalogueRead, ProjectionStore {
  constructor(
    readonly client: Client,
    private readonly active: Set<{ abort(): void }>,
    private readonly wallpapers: string,
    private readonly profilesIndex: string,
    private readonly assetColors: string,
    private readonly assetCapabilities: string
  ) {}

  readonly request = <T>(send: () => Promise<T> & { abort(): void }) =>
    Effect.tryPromise({
      try: (signal) => {
        const request = send();
        this.active.add(request);
        const abort = () => {
          request.abort();
        };
        signal.addEventListener('abort', abort, { once: true });
        if (signal.aborted) abort();
        return request.finally(() => {
          signal.removeEventListener('abort', abort);
          this.active.delete(request);
        });
      },
      catch: (cause) => new SearchRequestError({ cause }),
    });

  readonly wallpaper = Effect.fn('catalogue.storage.wallpaper')((id: string) =>
    read(
      'get',
      Effect.gen({ self: this }, function* () {
        const result = yield* getDocument(this, this.wallpapers, id);
        if (result === null) return null;
        const { userId, asset } = (yield* partialWallpaperResponse(result))._source;
        if (userId === undefined || asset?.deliverable === false) return null;
        return toWallpaper((yield* wallpaperResponse(result))._source);
      })
    )
  );
  readonly profile = Effect.fn('catalogue.storage.profile')((id: string) =>
    read(
      'get',
      Effect.gen({ self: this }, function* () {
        const result = yield* getDocument(this, this.profilesIndex, id);
        if (result === null) return null;
        const found = (yield* profileResponse(result))._source;
        const hdrs = found.pictureAssetId
          ? yield* readPictureHdrs(this, this.assetCapabilities, [found.pictureAssetId])
          : new Map();
        return withPictureHdr(found, hdrs);
      })
    )
  );
  readonly profileByHandle = Effect.fn('catalogue.storage.profile-by-handle')((handle: string) =>
    read(
      'search',
      Effect.gen({ self: this }, function* () {
        const normalized = handle.toLowerCase();
        const now = DateTime.formatIso(yield* DateTime.now);
        const [currentResult, aliasResult] = yield* Effect.all(
          [
            this.request(() =>
              this.client.search({
                index: this.profilesIndex,
                body: {
                  query: { term: { handle: normalized } },
                  sort: [{ claimGeneration: 'desc' }],
                  size: 1,
                },
              })
            ),
            this.request(() =>
              this.client.search({
                index: this.profilesIndex,
                body: aliasClaimSearch(normalized, now),
              })
            ),
          ],
          { concurrency: 2 }
        );
        const current = (yield* profileSearchResponse(currentResult.body)).hits.hits[0];
        const alias = (yield* profileSearchResponse(aliasResult.body)).hits.hits[0];
        const found =
          alias && (!current || alias.sort[0] > current.sort[0])
            ? alias._source
            : (current?._source ?? null);
        if (!found) return null;
        const hdrs = found.pictureAssetId
          ? yield* readPictureHdrs(this, this.assetCapabilities, [found.pictureAssetId])
          : new Map();
        return withPictureHdr(found, hdrs);
      })
    )
  );
  readonly searchProfiles = Effect.fn('catalogue.storage.search-profiles')(
    (selection: ProfileSearchSelection) =>
      read(
        'search',
        Effect.gen({ self: this }, function* () {
          const now = DateTime.formatIso(yield* DateTime.now);
          const result = yield* this.request(() =>
            this.client.search({
              index: this.profilesIndex,
              body: profileSearchBody(selection, now),
            })
          );
          const { hits } = yield* profileDiscoveryResponse(result.body);
          const hdrs = yield* readPictureHdrs(
            this,
            this.assetCapabilities,
            hits.hits.flatMap((hit) =>
              hit._source.pictureAssetId ? [hit._source.pictureAssetId] : []
            )
          );
          yield* recordTelemetry(() =>
            recordHistogram('opensearch.search.results', hits.hits.length, {
              'opensearch.index': this.profilesIndex,
            })
          );
          return {
            entries: hits.hits.map((hit) => ({
              profile: withPictureHdr(hit._source, hdrs),
              cursor: [...hit.sort],
            })),
          };
        })
      )
  );
  readonly profiles = Effect.fn('catalogue.storage.profiles')((ids: string[]) =>
    read(
      'mget',
      Effect.gen({ self: this }, function* () {
        if (ids.length === 0) return [];
        const result = yield* this.request(() =>
          this.client.mget({ index: this.profilesIndex, body: { ids } })
        );
        const { docs } = yield* profileBatchResponse(result.body);
        if (docs.length !== ids.length)
          return yield* new SearchRequestError({
            cause: new SearchProtocolError({ message: 'Invalid profile batch response' }),
          });
        const hdrs = yield* readPictureHdrs(
          this,
          this.assetCapabilities,
          docs.flatMap((doc) =>
            doc.found && doc._source.pictureAssetId ? [doc._source.pictureAssetId] : []
          )
        );
        return docs.map((document) =>
          document.found ? withPictureHdr(document._source, hdrs) : null
        );
      })
    )
  );
  private readonly searchPage = Effect.fn('catalogue.storage.search-page')(
    (selection: SearchSelection) =>
      Effect.gen({ self: this }, function* () {
        const result = yield* this.request(() =>
          this.client.search({ index: this.wallpapers, body: searchBody(selection) })
        );
        return (yield* wallpaperSearchResponse(selection, this.wallpapers)(result.body)).hits;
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
            'opensearch.index': this.wallpapers,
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
  readonly apply = Effect.fn('catalogue.storage.project')((change: ProjectionChange) => {
    const operation = {
      WallpaperUploaded: 'upsert',
      VariantAvailable: 'add_variant',
      ColorsMeasured: 'add_color_utilities',
      WallpaperPublished: 'publish',
      AssetCapabilitiesAnnounced: 'join_asset_capabilities',
      AssetColorsMeasured: 'join_asset_colors',
      ProfilePublished: 'profile_project',
    }[change._tag];
    return measure(
      operation,
      Effect.gen({ self: this }, function* (): Effect.fn.Return<
        ProjectionWrite,
        SearchRequestError | Schema.SchemaError
      > {
        if (change._tag === 'WallpaperPublished') return yield* this.applyPublication(change);
        if (change._tag === 'AssetCapabilitiesAnnounced')
          return yield* this.applyCapabilities(change);
        if (change._tag === 'AssetColorsMeasured')
          return projectionWrite(yield* this.applyAssetColors(change));
        if (change._tag !== 'ProfilePublished')
          return projectionWrite(yield* this.applyWallpaper(change));
        const result = yield* this.request(() =>
          this.client.update({
            index: this.profilesIndex,
            id: change.profile.id,
            body: profileUpdate(change.profile),
            refresh: true,
            retry_on_conflict: 5,
          })
        );
        return (yield* updateResponse(result.body)).result === 'noop'
          ? { _tag: 'Unchanged' }
          : { _tag: 'Applied' };
      })
    ).pipe(
      Effect.catch((error) => {
        const parsed = storageError(error._tag === 'SearchRequestError' ? error.cause : error);
        const type = parsed._tag === 'Some' ? parsed.value.meta.body?.error?.type : undefined;
        return type === 'mapper_parsing_exception' || type === 'strict_dynamic_mapping_exception'
          ? Effect.succeed<ProjectionWrite>({ _tag: 'Rejected' })
          : Effect.fail(new ProjectionUnavailable({ cause: error }));
      })
    );
  });
  private readonly applyWallpaper = Effect.fnUntraced(function* (
    this: SearchProjection,
    change: WallpaperChange
  ) {
    return yield* this.writeWallpaper(change.wallpaperId, (current) =>
      nextWallpaper(current, change)
    );
  });
  private readonly writeWallpaper = Effect.fnUntraced(function* (
    this: SearchProjection,
    wallpaperId: string,
    next: (current: StoredWallpaper | null) => StoredWallpaper | null
  ) {
    const { written } = yield* writeConditionally(this, {
      index: this.wallpapers,
      id: wallpaperId,
      decode: storedWallpaperResponse,
      identifies: (document) => document.wallpaperId === wallpaperId,
      next,
      complete: completeWallpaper,
    });
    return written;
  });
  /** Only the terminal snapshot itself leaves a tombstone where no document is stored. A replay of
   * anything earlier is already stopped by the Asset's own record. */
  private readonly endWallpaper = (
    wallpaperId: string,
    deletedAt: string,
    change: ProjectionChange
  ) => {
    const announced = change._tag === 'AssetCapabilitiesAnnounced' && change.snapshot.terminal;
    return this.writeWallpaper(wallpaperId, (current) =>
      current === null && !announced ? null : endedWallpaper(current, { wallpaperId, deletedAt })
    );
  };
  private readonly applyPublication = Effect.fnUntraced(function* (
    this: SearchProjection,
    change: Extract<ProjectionChange, { _tag: 'WallpaperPublished' }>
  ) {
    const { written, asset } = yield* joinAsset(this, this.assetCapabilities, change);
    const { occurrence, wallpaperId, profileId, assetId } = change;
    if (asset.terminal)
      return projectionWrite(yield* this.endWallpaper(wallpaperId, asset.deletedAt, change));
    const published = yield* this.applyWallpaper({
      _tag: 'AssetJoined',
      occurrence,
      wallpaperId,
      profileId,
      assetId,
      snapshot: asset.snapshot,
    });
    const colored = yield* this.applyAssetColors(change);
    return projectionWrite(written || published || colored);
  });
  private readonly applyCapabilities = Effect.fnUntraced(function* (
    this: SearchProjection,
    change: Extract<ProjectionChange, { _tag: 'AssetCapabilitiesAnnounced' }>
  ) {
    const { written, asset } = yield* joinAsset(this, this.assetCapabilities, change);
    const { assetId, wallpaperId } = asset;
    if (wallpaperId === undefined) return projectionWrite(written);
    const joined = yield* asset.terminal
      ? this.endWallpaper(wallpaperId, asset.deletedAt, change)
      : this.applyWallpaper({
          _tag: 'AssetJoined',
          occurrence: change.occurrence,
          wallpaperId,
          assetId,
          snapshot: asset.snapshot,
        });
    return projectionWrite(written || joined);
  });
  private readonly applyAssetColors = Effect.fnUntraced(function* (
    this: SearchProjection,
    change: Extract<ProjectionChange, { _tag: 'WallpaperPublished' | 'AssetColorsMeasured' }>
  ) {
    const { written, joined } = yield* joinAssetColors(this, this.assetColors, change);
    if (joined === null || (yield* assetEnded(this, this.assetCapabilities, change.assetId)))
      return written;
    return (yield* this.applyWallpaper(joined)) || written;
  });
}
function projectionWrite(written: boolean): ProjectionWrite {
  return { _tag: written ? 'Applied' : 'Unchanged' };
}
function read<T, E>(
  operation: string,
  request: Effect.Effect<T, E>
): Effect.Effect<T, CatalogueUnavailable> {
  return measure(operation, request).pipe(
    Effect.mapError((cause) => new CatalogueUnavailable({ cause }))
  );
}
const measure = Effect.fnUntraced(function* <T, E>(
  operation: string,
  request: Effect.Effect<T, E>
) {
  const start = yield* Clock.currentTimeMillis;
  return yield* request.pipe(
    Effect.onExit((exit) =>
      Clock.currentTimeMillis.pipe(
        Effect.flatMap((end) =>
          recordTelemetry(() => {
            const attributes = {
              'opensearch.operation': operation,
              'operation.success': Exit.isSuccess(exit),
            };
            recordCounter('opensearch.operation.total', 1, attributes);
            recordHistogram('opensearch.operation.duration_ms', end - start, attributes);
          })
        )
      )
    )
  );
});
function recordTelemetry(record: () => void): Effect.Effect<void> {
  return Effect.try(record).pipe(Effect.ignore);
}
export function openSearchLayer(
  options: OpenSearchGatewayOptions
): Layer.Layer<OpenSearchGateway | CatalogueRead | ProjectionStore, OpenSearchStartupError> {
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
      const wallpapers = options.wallpaperIndex ?? 'wallpapers';
      const profiles = options.profileIndex ?? 'profiles';
      const assetColors = options.assetColorsIndex ?? 'asset-colors';
      const assetCapabilities = options.assetCapabilitiesIndex ?? 'asset-capabilities';
      const adapter = new SearchProjection(
        client,
        active,
        wallpapers,
        profiles,
        assetColors,
        assetCapabilities
      );
      yield* ensureIndex(adapter, wallpapers, wallpapersIndexMapping);
      yield* ensureIndex(adapter, profiles, profilesIndexMapping);
      yield* ensureIndex(adapter, assetColors, assetColorsIndexMapping);
      yield* ensureIndex(adapter, assetCapabilities, assetCapabilitiesIndexMapping);
      const gateway: OpenSearchGateway = {
        read: adapter,
        projectionStore: adapter,
        check: Effect.fn('catalogue.storage.check')(() =>
          adapter
            .request(() => client.ping())
            .pipe(
              Effect.as(true),
              Effect.catch(() => Effect.succeed(false))
            )
        ),
      };
      return Context.make(OpenSearchGateway, gateway).pipe(
        Context.add(CatalogueRead, adapter),
        Context.add(ProjectionStore, adapter)
      );
    })
  );
}
