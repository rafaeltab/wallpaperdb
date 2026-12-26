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
import { BackfillStore } from '../../capabilities/backfill/index.js';
import { TombstonesUnavailable, TombstoneStore } from '../../capabilities/tombstones/index.js';
import { assetEnded, endAsset, joinAsset } from './asset-capabilities.js';
import { joinAssetColors, removeAssetColors } from './asset-colors.js';
import {
  getDocument,
  refreshIndex,
  SearchProtocolError,
  type SearchRequest,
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
import {
  type CatalogueIndices,
  catalogueIndices,
  type IndexOptions,
  openIndices,
} from './catalogue-indices.js';
import { searchDiagnostic, searchFailure } from './failures.js';
import { type OpenSearchStartupError, startupFailure } from './indices.js';
import { readProfile, readProfileByHandle, readProfiles, readSearchProfiles } from './profiles.js';
import { searchBody } from './query.js';
import { retryRejectedRead } from './rejected-reads.js';
import { profileUpdate } from './scripts.js';
import { storageRecovery } from './recovery.js';
import { measure, recordTelemetry } from './telemetry.js';
import { expiredTombstones, removalResponse } from './tombstones.js';
import {
  completeWallpaper,
  deletableWallpaperResponse,
  endedWallpaper,
  nextWallpaper,
  storedWallpaperResponse,
  type WallpaperChange,
} from './wallpaper-projection.js';
import { wallpaperWrites } from './wallpaper-writes.js';

export { profilePictureHdr } from './asset-capabilities.js';
export interface OpenSearchGatewayOptions extends IndexOptions {
  readonly url: string;
  readonly username?: string;
  readonly password?: string;
}
export interface OpenSearchGateway {
  readonly read: CatalogueRead;
  readonly projectionStore: ProjectionStore;
  check(): Effect.Effect<boolean>;
}
export { OpenSearchStartupError } from './indices.js';
export const OpenSearchGateway = Context.Service<OpenSearchGateway>(
  'wallpaperdb.gateway.opensearch.OpenSearchGateway'
);
class SearchProjection implements CatalogueRead, ProjectionStore, TombstoneStore {
  constructor(
    readonly client: Client,
    private readonly active: Set<{ abort(): void }>,
    private readonly indices: CatalogueIndices
  ) {
    this.writes = wallpaperWrites(refreshIndex(this, indices.wallpapers));
    this.recovery = storageRecovery(getDocument(this, indices.wallpapers, 'availability'));
  }
  private readonly writes: ReturnType<typeof wallpaperWrites>;
  private readonly recovery: ReturnType<typeof storageRecovery>;

  readonly request: SearchRequest = (send) =>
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
        const result = yield* getDocument(this, this.indices.wallpapers, id);
        if (result === null) return null;
        const { userId, deleted, asset } = (yield* partialWallpaperResponse(result))._source;
        if (deleted === true || userId === undefined || asset?.deliverable !== true) return null;
        return toWallpaper((yield* wallpaperResponse(result))._source);
      })
    )
  );
  readonly profile = Effect.fn('catalogue.storage.profile')((id: string) =>
    read('get', readProfile(this, this.indices, id))
  );
  readonly profileByHandle = Effect.fn('catalogue.storage.profile-by-handle')((handle: string) =>
    read('search', readProfileByHandle(this, this.indices, handle))
  );
  readonly searchProfiles = Effect.fn('catalogue.storage.search-profiles')(
    (selection: ProfileSearchSelection) =>
      read('search', readSearchProfiles(this, this.indices, selection))
  );
  readonly profiles = Effect.fn('catalogue.storage.profiles')((ids: string[]) =>
    read('mget', readProfiles(this, this.indices, ids))
  );
  private readonly searchPage = Effect.fn('catalogue.storage.search-page')(
    (selection: SearchSelection) =>
      Effect.gen({ self: this }, function* () {
        const result = yield* this.request(() =>
          this.client.search({ index: this.indices.wallpapers, body: searchBody(selection) })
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
            index: this.indices.profiles,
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
          : Effect.andThen(
              this.recovery.failed,
              Effect.fail(new ProjectionUnavailable({ cause: error }))
            );
      }),
      (apply) => Effect.andThen(this.recovery.recovered, apply)
    );
  });
  readonly removeStoredUntil = (instant: string) =>
    this.removeDeletedUntil([this.indices.profiles, this.indices.wallpapers], instant);
  /** Ended Assets are stored without a refresh, and the sweep only finds searchable records. */
  readonly removeEndedAssetsUntil = (instant: string) =>
    this.removeDeletedUntil(
      [this.indices.assetCapabilities],
      instant,
      refreshIndex(this, this.indices.assetCapabilities)
    );
  /** Each index must store as `deletedAt` when a tombstone was created. */
  private readonly removeDeletedUntil = Effect.fn('catalogue.storage.remove-tombstones')(
    (
      index: string[],
      instant: string,
      refresh: Effect.Effect<void, SearchRequestError | Schema.SchemaError> = Effect.void
    ) =>
      measure(
        'remove_tombstones',
        Effect.gen({ self: this }, function* () {
          yield* refresh;
          const result = yield* this.request(() =>
            this.client.deleteByQuery({
              index,
              body: expiredTombstones(instant),
              conflicts: 'proceed',
              refresh: true,
            })
          );
          return (yield* removalResponse(result.body)).deleted;
        })
      ).pipe(
        Effect.mapError((cause) => new TombstonesUnavailable({ cause })),
        Effect.tapError((error) =>
          Effect.logError('Tombstone sweep failed', { cause: searchDiagnostic(error.cause) })
        )
      )
  );
  private readonly applyWallpaper = Effect.fnUntraced(function* (
    this: SearchProjection,
    change: WallpaperChange
  ) {
    const { written } = yield* writeConditionally(this, {
      index: this.indices.wallpapers,
      id: change.wallpaperId,
      decode: storedWallpaperResponse,
      identifies: (document) => document.wallpaperId === change.wallpaperId,
      next: (current) => nextWallpaper(current, change),
      complete: completeWallpaper,
      commit: this.writes.commit,
    });
    // The change may be reflected by a write whose refresh failed or is still pending.
    if (!written) yield* this.writes.refreshed;
    return written;
  });
  private readonly deleteWallpaper = Effect.fnUntraced(function* (
    this: SearchProjection,
    wallpaperId: string,
    deletedAt: string,
    onlyStored = false
  ) {
    const { written } = yield* writeConditionally(this, {
      index: this.indices.wallpapers,
      id: wallpaperId,
      decode: deletableWallpaperResponse,
      identifies: (document) => document.wallpaperId === wallpaperId,
      next: (current) =>
        current === null && onlyStored ? null : endedWallpaper(current, { wallpaperId, deletedAt }),
      commit: this.writes.commit,
    });
    if (!written) yield* this.writes.refreshed;
    return written;
  });
  private readonly applyDeletion = Effect.fnUntraced(function* (
    this: SearchProjection,
    { wallpaperId, assetId }: Extract<ProjectionChange, { _tag: 'WallpaperDeleted' }>
  ) {
    const deletedAt = DateTime.formatIso(yield* DateTime.now);
    const deleted = yield* this.deleteWallpaper(wallpaperId, deletedAt);
    const ended = yield* endAsset(this, this.indices.assetCapabilities, {
      assetId,
      wallpaperId,
      deletedAt,
    });
    const forgotten = yield* removeAssetColors(this, this.indices.assetColors, assetId);
    return projectionWrite(deleted || ended || forgotten);
  });
  /** Only the terminal snapshot itself leaves a tombstone where no document is stored. A replay of
   * anything earlier is already stopped by the Asset's own record. */
  private readonly endWallpaper = (
    wallpaperId: string,
    deletedAt: string,
    change: ProjectionChange
  ) => {
    const announced = change._tag === 'AssetCapabilitiesAnnounced' && change.snapshot.terminal;
    return this.deleteWallpaper(wallpaperId, deletedAt, !announced);
  };
  private readonly applyPublication = Effect.fnUntraced(function* (
    this: SearchProjection,
    change: Extract<ProjectionChange, { _tag: 'WallpaperPublished' }>
  ) {
    const { written, asset } = yield* joinAsset(this, this.indices.assetCapabilities, change);
    const { occurrence, wallpaperId, version, profileId, assetId } = change;
    if (asset.terminal) {
      const forgotten = yield* removeAssetColors(this, this.indices.assetColors, assetId);
      const ended = yield* this.endWallpaper(wallpaperId, asset.deletedAt, change);
      return projectionWrite(forgotten || ended);
    }
    const published = yield* this.applyWallpaper({
      _tag: 'AssetJoined',
      occurrence,
      wallpaperId,
      publication: { version, profileId },
      assetId,
      snapshot: asset.snapshot,
      announcedAt: asset.announcedAt,
    });
    const colored = yield* this.applyAssetColors(change);
    return projectionWrite(written || published || colored);
  });
  private readonly applyCapabilities = Effect.fnUntraced(function* (
    this: SearchProjection,
    change: Extract<ProjectionChange, { _tag: 'AssetCapabilitiesAnnounced' }>
  ) {
    const { written, asset } = yield* joinAsset(this, this.indices.assetCapabilities, change);
    const { assetId, wallpaperId } = asset;
    const forgotten =
      asset.terminal && (yield* removeAssetColors(this, this.indices.assetColors, assetId));
    if (wallpaperId === undefined) return projectionWrite(written || forgotten);
    const joined = yield* asset.terminal
      ? this.endWallpaper(wallpaperId, asset.deletedAt, change)
      : this.applyWallpaper({
          _tag: 'AssetJoined',
          occurrence: change.occurrence,
          wallpaperId,
          assetId,
          snapshot: asset.snapshot,
          announcedAt: asset.announcedAt,
        });
    return projectionWrite(written || forgotten || joined);
  });
  private readonly applyAssetColors = Effect.fnUntraced(function* (
    this: SearchProjection,
    change: Extract<ProjectionChange, { _tag: 'WallpaperPublished' | 'AssetColorsMeasured' }>
  ) {
    const { assetId } = change;
    const ended = () => assetEnded(this, this.indices.assetCapabilities, assetId);
    const forget = () => removeAssetColors(this, this.indices.assetColors, assetId);
    if (yield* ended()) return yield* forget();
    const { written, joined } = yield* joinAssetColors(this, this.indices.assetColors, change);
    // An end that came after the first check may have missed the record just written.
    if (yield* ended()) {
      yield* forget();
      return false;
    }
    if (joined === null) return written;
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
  return retryRejectedRead(measure(operation, request)).pipe(
    Effect.mapError((cause) => new CatalogueUnavailable({ cause }))
  );
}
export function openSearchLayer(
  options: OpenSearchGatewayOptions
): Layer.Layer<
  OpenSearchGateway | CatalogueRead | ProjectionStore | TombstoneStore | BackfillStore,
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
      const indices = catalogueIndices(options);
      const adapter = new SearchProjection(client, active, indices);
      const backfills = yield* openIndices(adapter.request, client, indices, options);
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
        Context.add(TombstoneStore, adapter),
        Context.add(BackfillStore, backfills)
      );
    })
  );
}
