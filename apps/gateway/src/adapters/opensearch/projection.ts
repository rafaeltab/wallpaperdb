import { DateTime, Effect, Exit, Schedule, type Schema, Semaphore } from 'effect';
import {
  compatibleMeasurements,
  type ProjectCatalogue,
  type ProjectionChange,
  type ProjectionOutcome,
  ProjectionUnavailable,
  tombstoneCutoffs,
} from '../../capabilities/projection/index.js';
import type { CatalogueIndices } from './catalogue-indices.js';
import {
  getDocument,
  refreshIndex,
  type SearchRequestError,
  type SearchStorage,
  writeConditionally,
} from './conditional-write.js';
import { storageError, updateResponse } from './documents.js';
import { searchDiagnostic } from './failures.js';
import {
  type AssetChange,
  type AssetColorChange,
  assetColorsId,
  assetColorsResponse,
  assetRecordResponse,
  completeWallpaper,
  type DeletableWallpaper,
  deletableWallpaperResponse,
  endableAssetResponse,
  endedWallpaper,
  expiredTombstones,
  hasColorBank,
  joinedAssetColors,
  nextAssetColors,
  nextAssetRecord,
  nextWallpaper,
  profileUpdate,
  removalResponse,
  type StoredWallpaper,
  storedWallpaperResponse,
  type WallpaperChange,
} from './projection-records.js';
import { measure } from './telemetry.js';

type WriteError = SearchRequestError | Schema.SchemaError;
type SendWrite<E> = (refresh: boolean) => Effect.Effect<boolean, E>;

/** With the request that follows, this stays near the 30 seconds after which the NATS client
 * requests extra deliveries if every slot is held. */
const longestRecoveryHold = '20 seconds';

const operations: Record<ProjectionChange['_tag'], string> = {
  WallpaperPublished: 'publish',
  AssetCapabilitiesAnnounced: 'join_asset_capabilities',
  AssetColorsMeasured: 'join_asset_colors',
  WallpaperDeleted: 'delete',
  ProfilePublished: 'profile_project',
  ProfileDeleted: 'profile_delete',
};

function isMappingRejection(error: WriteError): boolean {
  const parsed = storageError(error._tag === 'SearchRequestError' ? error.cause : error);
  const type = parsed._tag === 'Some' ? parsed.value.meta.body?.error?.type : undefined;
  return type === 'mapper_parsing_exception' || type === 'strict_dynamic_mapping_exception';
}

function outcomeOf(written: boolean): ProjectionOutcome {
  return { _tag: written ? 'Completed' : 'Ignored' };
}

export class CatalogueProjection implements ProjectCatalogue {
  private readonly refreshing = Semaphore.makeUnsafe(1);
  // The search server buffers every field of a utility bank until a refresh. Parallel banks trip
  // its circuit breaker at a 512 MB heap and fail reads too.
  private readonly colorWrites = Semaphore.makeUnsafe(1);
  private readonly probing = Semaphore.makeUnsafe(1);
  private refreshStarted = 0;
  private latestRefresh: { readonly number: number; readonly exit: Exit.Exit<void, WriteError> } = {
    number: 0,
    exit: Exit.void,
  };
  private activeWallpaperWrites = 0;
  private storageFailing = false;

  constructor(
    private readonly storage: SearchStorage,
    private readonly indices: CatalogueIndices
  ) {}

  /** Succeeds after a wallpaper index refresh that started later than this call. */
  private readonly refreshed: Effect.Effect<void, WriteError> = Effect.suspend(() => {
    const needed = this.refreshStarted + 1;
    return this.refreshing.withPermit(
      Effect.suspend(() => {
        if (this.latestRefresh.number >= needed) return this.latestRefresh.exit;
        const number = ++this.refreshStarted;
        return Effect.exit(refreshIndex(this.storage, this.indices.wallpapers)).pipe(
          Effect.flatMap((exit) => {
            this.latestRefresh = { number, exit };
            return exit;
          })
        );
      })
    );
  });

  private readonly shareRefresh = <E>(send: SendWrite<E>) =>
    Effect.acquireUseRelease(
      Effect.sync(() => ++this.activeWallpaperWrites),
      // A write that would not share its refresh saves the round trip.
      (writers) =>
        writers === 1
          ? send(true)
          : Effect.tap(send(false), (written) => (written ? this.refreshed : Effect.void)),
      () => Effect.sync(() => this.activeWallpaperWrites--)
    );

  /** Holds changes back while storage is down, spreading delivery attempts over a minute. */
  private readonly waitForRecovery = Effect.suspend(() =>
    this.storageFailing
      ? this.probing
          .withPermit(
            Effect.gen({ self: this }, function* () {
              if (!this.storageFailing) return;
              yield* Effect.logWarning('Projection waits for storage');
              yield* getDocument(this.storage, this.indices.wallpapers, 'availability').pipe(
                Effect.retry(Schedule.spaced('1 second'))
              );
              this.storageFailing = false;
            })
          )
          .pipe(Effect.timeoutOption(longestRecoveryHold), Effect.ignore)
      : Effect.void
  );

  private readonly writeWallpaper = Effect.fnUntraced(function* <
    Document extends StoredWallpaper | DeletableWallpaper,
  >(
    this: CatalogueProjection,
    options: {
      readonly id: string;
      readonly decode: (response: unknown) => Effect.Effect<
        {
          readonly _index: string;
          readonly _id: string;
          readonly _seq_no: number;
          readonly _primary_term: number;
          readonly _source: Document;
        },
        Schema.SchemaError
      >;
      readonly next: (current: Document | null) => Document | null;
      readonly complete?: (document: Document) => object;
      readonly serializesColorBank: (document: Document) => boolean;
    }
  ) {
    const { written } = yield* writeConditionally(this.storage, {
      index: this.indices.wallpapers,
      id: options.id,
      decode: options.decode,
      identifies: (document) => document.wallpaperId === options.id,
      next: options.next,
      complete: options.complete,
      commit: (document, send) =>
        options.serializesColorBank(document)
          ? this.colorWrites.withPermit(send(true))
          : this.shareRefresh(send),
    });
    // The change may be reflected by a write whose refresh failed or is still pending.
    if (!written) yield* this.refreshed;
    return written;
  });

  readonly record = Effect.fn('catalogue.project')((change: ProjectionChange) =>
    Effect.gen({ self: this }, function* (): Effect.fn.Return<
      ProjectionOutcome,
      ProjectionUnavailable
    > {
      if (change._tag === 'AssetColorsMeasured' && !compatibleMeasurements(change))
        return { _tag: 'Rejected', reason: 'incompatible-color-measurements' };
      return yield* this.projectInStorage(change);
    })
  );

  private readonly projectInStorage = Effect.fn('catalogue.storage.project')(
    (change: ProjectionChange) =>
      Effect.gen({ self: this }, function* (): Effect.fn.Return<
        ProjectionOutcome,
        ProjectionUnavailable
      > {
        yield* this.waitForRecovery;
        return yield* measure(operations[change._tag], this.applyChange(change)).pipe(
          Effect.catch((error) => {
            if (isMappingRejection(error))
              return Effect.succeed<ProjectionOutcome>({
                _tag: 'Rejected',
                reason: 'invalid-projection',
              });
            this.storageFailing = true;
            return Effect.fail(new ProjectionUnavailable({ cause: error }));
          })
        );
      })
  );

  readonly sweepTombstones = Effect.fn('catalogue.tombstones.sweep')(function* (
    this: CatalogueProjection
  ): Effect.fn.Return<number, ProjectionUnavailable> {
    const { tombstonesBefore, endedAssetsBefore } = tombstoneCutoffs(yield* DateTime.now);
    const tombstones = yield* this.removeDeletedUntil(
      [this.indices.profiles, this.indices.wallpapers],
      tombstonesBefore
    );
    // Ended Assets are stored without a refresh, and the sweep only finds searchable records.
    const endedAssets = yield* this.removeDeletedUntil(
      [this.indices.assetCapabilities],
      endedAssetsBefore,
      refreshIndex(this.storage, this.indices.assetCapabilities)
    );
    yield* Effect.annotateCurrentSpan({
      'catalogue.tombstones.removed': tombstones,
      'catalogue.ended_assets.removed': endedAssets,
    });
    return tombstones + endedAssets;
  });

  private readonly applyChange = Effect.fnUntraced(function* (
    this: CatalogueProjection,
    change: ProjectionChange
  ): Effect.fn.Return<ProjectionOutcome, WriteError> {
    switch (change._tag) {
      case 'WallpaperPublished':
        return outcomeOf(yield* this.applyPublication(change));
      case 'AssetCapabilitiesAnnounced':
        return outcomeOf(yield* this.applyCapabilities(change));
      case 'AssetColorsMeasured':
        return outcomeOf(yield* this.applyAssetColors(change));
      case 'WallpaperDeleted':
        return outcomeOf(yield* this.applyDeletion(change));
      case 'ProfilePublished':
      case 'ProfileDeleted':
        return outcomeOf(yield* this.applyProfile(change));
    }
  });

  private readonly applyProfile = Effect.fnUntraced(function* (
    this: CatalogueProjection,
    change: Extract<ProjectionChange, { _tag: 'ProfilePublished' | 'ProfileDeleted' }>
  ) {
    const document =
      change._tag === 'ProfilePublished'
        ? change.profile
        : {
            id: change.profileId,
            version: change.version,
            deletedAt: DateTime.formatIso(yield* DateTime.now),
          };
    const result = yield* this.storage.request(() =>
      this.storage.client.update({
        index: this.indices.profiles,
        id: document.id,
        body: profileUpdate(document),
        refresh: true,
        retry_on_conflict: 5,
      })
    );
    return (yield* updateResponse(result.body)).result !== 'noop';
  });

  private readonly applyWallpaper = (change: WallpaperChange) =>
    this.writeWallpaper({
      id: change.wallpaperId,
      decode: storedWallpaperResponse,
      next: (current) => nextWallpaper(current, change),
      complete: completeWallpaper,
      serializesColorBank: hasColorBank,
    });

  private readonly deleteWallpaper = (wallpaperId: string, deletedAt: string, onlyStored = false) =>
    this.writeWallpaper({
      id: wallpaperId,
      decode: deletableWallpaperResponse,
      next: (current) =>
        current === null && onlyStored ? null : endedWallpaper(current, { wallpaperId, deletedAt }),
      serializesColorBank: () => false,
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

  private readonly applyDeletion = Effect.fnUntraced(function* (
    this: CatalogueProjection,
    { wallpaperId, assetId }: Extract<ProjectionChange, { _tag: 'WallpaperDeleted' }>
  ) {
    const deletedAt = DateTime.formatIso(yield* DateTime.now);
    const deleted = yield* this.deleteWallpaper(wallpaperId, deletedAt);
    const ended = yield* this.endAsset({ assetId, wallpaperId, deletedAt });
    const forgotten = yield* this.removeAssetColors(assetId);
    return deleted || ended || forgotten;
  });

  private readonly applyPublication = Effect.fnUntraced(function* (
    this: CatalogueProjection,
    change: Extract<ProjectionChange, { _tag: 'WallpaperPublished' }>
  ) {
    const { written, asset } = yield* this.joinAsset(change);
    const { occurrence, wallpaperId, version, profileId, assetId } = change;
    if (asset.terminal) {
      const forgotten = yield* this.removeAssetColors(assetId);
      const ended = yield* this.endWallpaper(wallpaperId, asset.deletedAt, change);
      return forgotten || ended;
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
    return written || published || colored;
  });

  private readonly applyCapabilities = Effect.fnUntraced(function* (
    this: CatalogueProjection,
    change: Extract<ProjectionChange, { _tag: 'AssetCapabilitiesAnnounced' }>
  ) {
    const { written, asset } = yield* this.joinAsset(change);
    const { assetId, wallpaperId } = asset;
    const forgotten = asset.terminal && (yield* this.removeAssetColors(assetId));
    if (wallpaperId === undefined) return written || forgotten;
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
    return written || forgotten || joined;
  });

  private readonly applyAssetColors = Effect.fnUntraced(function* (
    this: CatalogueProjection,
    change: AssetColorChange
  ) {
    const { assetId } = change;
    if (yield* this.assetEnded(assetId)) return yield* this.removeAssetColors(assetId);
    const { written, joined } = yield* this.joinAssetColors(change);
    // An end that came after the first check may have missed the record just written.
    if (yield* this.assetEnded(assetId)) {
      yield* this.removeAssetColors(assetId);
      return false;
    }
    if (joined === null) return written;
    return (yield* this.applyWallpaper(joined)) || written;
  });

  /** Keeps this half and returns both. Replays return them again, so an interrupted join completes. */
  private readonly joinAsset = Effect.fn('catalogue.storage.join-asset')(function* (
    this: CatalogueProjection,
    change: AssetChange
  ) {
    const assetId = change._tag === 'WallpaperPublished' ? change.assetId : change.snapshot.assetId;
    const now = DateTime.formatIso(yield* DateTime.now);
    const { written, document } = yield* writeConditionally(this.storage, {
      index: this.indices.assetCapabilities,
      id: assetId,
      decode: assetRecordResponse,
      identifies: (stored) => stored.assetId === assetId,
      next: (current) => nextAssetRecord(current ?? { assetId, terminal: false }, change, now),
    });
    return { written, asset: document ?? { assetId, terminal: false as const } };
  });

  /** Ends the Asset of a deleted Wallpaper, whether or not Asset has announced its end yet. */
  private readonly endAsset = Effect.fn('catalogue.storage.end-asset')(function* (
    this: CatalogueProjection,
    {
      assetId,
      wallpaperId,
      deletedAt,
    }: { readonly assetId: string; readonly wallpaperId: string; readonly deletedAt: string }
  ) {
    const { written } = yield* writeConditionally(this.storage, {
      index: this.indices.assetCapabilities,
      id: assetId,
      decode: endableAssetResponse,
      identifies: (stored) => stored.assetId === assetId,
      next: (current) =>
        current !== null && 'terminal' in current
          ? null
          : {
              assetId,
              wallpaperId: current?.wallpaperId ?? wallpaperId,
              terminal: true as const,
              deletedAt,
            },
    });
    return written;
  });

  private readonly assetEnded = Effect.fnUntraced(function* (
    this: CatalogueProjection,
    assetId: string
  ) {
    const stored = yield* getDocument(this.storage, this.indices.assetCapabilities, assetId);
    return stored !== null && (yield* assetRecordResponse(stored))._source.terminal;
  });

  /** Keeps this half and returns the joined colors once the Wallpaper reference and the measurement
   * name the same Asset and Source. Replays return the join again, so a projection that stopped
   * between the two documents completes on redelivery. */
  private readonly joinAssetColors = Effect.fn('catalogue.storage.join-asset-colors')(function* (
    this: CatalogueProjection,
    change: AssetColorChange
  ) {
    const { assetId, sourceId } = change;
    const { written, document } = yield* writeConditionally(this.storage, {
      index: this.indices.assetColors,
      id: assetColorsId(assetId, sourceId),
      decode: assetColorsResponse,
      identifies: (stored) => stored.assetId === assetId && stored.sourceId === sourceId,
      next: (current) => nextAssetColors(current, change),
    });
    return { written, joined: joinedAssetColors(document, assetId, sourceId) };
  });

  /** Removes the records of every Source of an Asset. A record that changes meanwhile stays, so
   * whoever writes one checks afterwards whether the Asset has ended. */
  private readonly removeAssetColors = Effect.fn('catalogue.storage.remove-asset-colors')(
    function* (this: CatalogueProjection, assetId: string) {
      // Records are written without a refresh, and the query only finds searchable ones.
      yield* refreshIndex(this.storage, this.indices.assetColors);
      const result = yield* this.storage.request(() =>
        this.storage.client.deleteByQuery({
          index: this.indices.assetColors,
          body: { query: { term: { assetId } } },
          conflicts: 'proceed',
          refresh: true,
        })
      );
      return (yield* removalResponse(result.body)).deleted > 0;
    }
  );

  /** Each index must store as `deletedAt` when a tombstone was created. */
  private readonly removeDeletedUntil = Effect.fn('catalogue.storage.remove-tombstones')(
    (index: string[], instant: string, refresh: Effect.Effect<void, WriteError> = Effect.void) =>
      measure(
        'remove_tombstones',
        Effect.gen({ self: this }, function* () {
          yield* refresh;
          const result = yield* this.storage.request(() =>
            this.storage.client.deleteByQuery({
              index,
              body: expiredTombstones(instant),
              conflicts: 'proceed',
              refresh: true,
            })
          );
          return (yield* removalResponse(result.body)).deleted;
        })
      ).pipe(
        Effect.mapError((cause) => new ProjectionUnavailable({ cause })),
        Effect.tapError((error) =>
          Effect.logError('Tombstone sweep failed', { cause: searchDiagnostic(error.cause) })
        )
      )
  );
}
