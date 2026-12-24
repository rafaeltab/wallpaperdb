import { Client } from '@opensearch-project/opensearch';
import { recordHistogram } from '@wallpaperdb/telemetry';
import { Context, DateTime, Effect, Layer, type Schema } from 'effect';
import {
  CatalogueRead,
  CatalogueUnavailable,
  type ProfileSearchSelection,
  type SearchSelection,
} from '../../capabilities/catalogue/index.js';
import {
  type ProjectionChange,
  ProjectionStore,
  ProjectionUnavailable,
  type ProjectionWrite,
} from '../../capabilities/projection/index.js';
import { TombstonesUnavailable, TombstoneStore } from '../../capabilities/tombstones/index.js';
import { assetCapabilitiesIndexMapping, assetEnded, joinAsset } from './asset-capabilities.js';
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
  samePageCursors,
  storageError,
  toWallpaper,
  updateResponse,
  wallpaperResponse,
  wallpaperSearchResponse,
} from './documents.js';
import { searchFailure } from './failures.js';
import { ensureIndex, type OpenSearchStartupError, startupFailure } from './indices.js';
import { profilesIndexMapping, wallpapersIndexMapping } from './mappings.js';
import { readProfile, readProfileByHandle, readProfiles, readSearchProfiles } from './profiles.js';
import { searchBody } from './query.js';
import { profileUpdate } from './scripts.js';
import { measure, recordTelemetry } from './telemetry.js';
import { expiredTombstones, removalResponse } from './tombstones.js';
import {
  completeWallpaper,
  endedWallpaper,
  nextWallpaper,
  storedWallpaperResponse,
  type StoredWallpaper,
  type WallpaperChange,
} from './wallpaper-projection.js';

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
class SearchProjection implements CatalogueRead, ProjectionStore, TombstoneStore {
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
      catch: (cause) => new SearchRequestError({ cause: searchFailure(cause) }),
    });

  readonly wallpaper = Effect.fn('catalogue.storage.wallpaper')((id: string) =>
    read(
      'get',
      Effect.gen({ self: this }, function* () {
        const result = yield* getDocument(this, this.wallpapers, id);
        if (result === null) return null;
        const { userId, deleted, asset } = (yield* partialWallpaperResponse(result))._source;
        if (deleted === true || userId === undefined || asset?.deliverable !== true) return null;
        return toWallpaper((yield* wallpaperResponse(result))._source);
      })
    )
  );
  private get profileIndices() {
    return { profiles: this.profilesIndex, assetCapabilities: this.assetCapabilities };
  }

  readonly profile = Effect.fn('catalogue.storage.profile')((id: string) =>
    read('get', readProfile(this, this.profileIndices, id))
  );
  readonly profileByHandle = Effect.fn('catalogue.storage.profile-by-handle')((handle: string) =>
    read('search', readProfileByHandle(this, this.profileIndices, handle))
  );
  readonly searchProfiles = Effect.fn('catalogue.storage.search-profiles')(
    (selection: ProfileSearchSelection) =>
      read('search', readSearchProfiles(this, this.profileIndices, selection))
  );
  readonly profiles = Effect.fn('catalogue.storage.profiles')((ids: string[]) =>
    read('mget', readProfiles(this, this.profileIndices, ids))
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
      WallpaperPublished: 'publish',
      AssetCapabilitiesAnnounced: 'join_asset_capabilities',
      AssetColorsMeasured: 'join_asset_colors',
      WallpaperDeleted: 'delete',
      ProfilePublished: 'profile_project',
      ProfileDeleted: 'profile_delete',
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
        if (change._tag === 'WallpaperDeleted') return yield* this.applyDeletion(change);
        const document =
          change._tag === 'ProfilePublished'
            ? change.profile
            : {
                id: change.profileId,
                version: change.version,
                deletedAt: DateTime.formatIso(yield* DateTime.now),
              };
        const result = yield* this.request(() =>
          this.client.update({
            index: this.profilesIndex,
            id: document.id,
            body: profileUpdate(document),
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
  readonly removeStoredUntil = Effect.fn('catalogue.storage.remove-tombstones')((instant: string) =>
    measure(
      'remove_tombstones',
      Effect.gen({ self: this }, function* () {
        const result = yield* this.request(() =>
          this.client.deleteByQuery({
            // Every index listed here stores when a tombstone was created as `deletedAt`.
            index: [this.profilesIndex, this.wallpapers],
            body: expiredTombstones(instant),
            conflicts: 'proceed',
            refresh: true,
          })
        );
        return (yield* removalResponse(result.body)).deleted;
      })
    ).pipe(Effect.mapError((cause) => new TombstonesUnavailable({ cause })))
  );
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
  private readonly applyDeletion = Effect.fnUntraced(function* (
    this: SearchProjection,
    { wallpaperId }: Extract<ProjectionChange, { _tag: 'WallpaperDeleted' }>
  ) {
    const deletedAt = DateTime.formatIso(yield* DateTime.now);
    return projectionWrite(
      yield* this.writeWallpaper(wallpaperId, (current) =>
        endedWallpaper(current, { wallpaperId, deletedAt })
      )
    );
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
export function openSearchLayer(
  options: OpenSearchGatewayOptions
): Layer.Layer<
  OpenSearchGateway | CatalogueRead | ProjectionStore | TombstoneStore,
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
        Context.add(ProjectionStore, adapter),
        Context.add(TombstoneStore, adapter)
      );
    })
  );
}
