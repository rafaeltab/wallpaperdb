import { DateTime, Effect } from 'effect';
import {
  type AssetCapability,
  type CatalogueRead,
  CatalogueUnavailable,
  type ColorDescriptor,
  type Profile,
  type ProfileSearchBatch,
  type ProfileSearchSelection,
  type SearchBatch,
  type SearchSelection,
  type Wallpaper,
} from '../../../src/capabilities/catalogue/index.js';
import {
  type AssetSnapshot,
  compatibleMeasurements,
  type ProjectCatalogue,
  type ProjectionChange,
  type ProjectionOutcome,
  tombstoneCutoffs,
} from '../../../src/capabilities/projection/index.js';
import {
  type MeasuredWallpaper,
  pageProfiles,
  pageWallpapers,
  rankWallpapers,
  resolveHandle,
} from './controlled-catalogue-search.js';

interface LiveWallpaperRecord {
  readonly kind: 'live';
  readonly wallpaperId: string;
  readonly version: number;
  readonly profileId: string;
  readonly assetId: string;
  readonly sourceId: string;
  readonly uploadedAt: string;
}

interface TombstoneWallpaperRecord {
  readonly kind: 'tombstone';
  readonly storedAt: string;
}

type WallpaperRecord = LiveWallpaperRecord | TombstoneWallpaperRecord;

interface LiveAssetRecord {
  readonly kind: 'live';
  readonly revision: bigint;
  readonly capabilities: readonly AssetCapability[];
  readonly announcedAt: string;
}

interface EndedAssetRecord {
  readonly kind: 'ended';
  readonly storedAt: string;
}

type AssetRecord = LiveAssetRecord | EndedAssetRecord;

interface LiveProfileRecord {
  readonly kind: 'live';
  readonly profile: Profile;
}

interface TombstoneProfileRecord {
  readonly kind: 'tombstone';
  readonly version: number;
  readonly storedAt: string;
}

type ProfileRecord = LiveProfileRecord | TombstoneProfileRecord;

interface AssetColorsRecord {
  readonly revision: number;
  readonly descriptor: ColorDescriptor;
  readonly measuredAt: string;
}

function latest(...times: ReadonlyArray<string | undefined>): string {
  return times.reduce<string>((last, time) => (time && time > last ? time : last), '');
}

function expandAssetCapabilities(snapshot: AssetSnapshot): AssetCapability[] {
  return snapshot.capabilities.map((capability) => ({
    kind: capability.kind,
    format: capability.format,
    motion: capability.motion,
    range: capability.range,
    gamut: capability.gamut,
    depth: capability.depth,
    alpha: capability.alpha,
    coverage: capability.coverage.map(({ nativeIndex, limitsIndex }) => {
      const size = snapshot.nativeCoverage[nativeIndex];
      const limits = limitsIndex === null ? null : (snapshot.limits[limitsIndex] ?? null);
      return {
        width: size?.width ?? 0,
        height: size?.height ?? 0,
        limits,
      };
    }),
  }));
}

function profileVersion(record: ProfileRecord | undefined): number {
  if (record === undefined) return 0;
  return record.kind === 'live' ? record.profile.version : record.version;
}

export class ControlledCatalogueStore implements CatalogueRead, ProjectCatalogue {
  readonly selections: SearchSelection[] = [];
  readonly profileSelections: ProfileSearchSelection[] = [];
  unavailable = false;

  private responseOverride: SearchBatch | undefined;
  private profileResponseOverride: ProfileSearchBatch | undefined;
  private readonly directWallpapers = new Map<string, Wallpaper>();
  private readonly wallpapers = new Map<string, WallpaperRecord>();
  private readonly assets = new Map<string, AssetRecord>();
  private readonly colors = new Map<string, AssetColorsRecord>();
  private readonly profileRecords = new Map<string, ProfileRecord>();

  setWallpaperSearchResult(entries: SearchBatch['entries'], total = entries.length): void {
    this.responseOverride = { entries, total };
  }

  setProfileSearchResult(entries: ProfileSearchBatch['entries']): void {
    this.profileResponseOverride = { entries };
  }

  storeWallpaper(item: Wallpaper): void {
    this.directWallpapers.set(item.wallpaperId, item);
  }

  storeProfile(item: Profile): void {
    this.profileRecords.set(item.id, { kind: 'live', profile: item });
  }

  private clearAssetColors(assetId: string): void {
    const prefix = `${assetId}:`;
    for (const key of this.colors.keys()) {
      if (key.startsWith(prefix)) this.colors.delete(key);
    }
  }

  private markAssetEnded(assetId: string, now: string): void {
    if (this.assets.get(assetId)?.kind !== 'ended') {
      this.assets.set(assetId, { kind: 'ended', storedAt: now });
    }
    this.clearAssetColors(assetId);
  }

  readonly record = Effect.fn('test.catalogue.record')(function* (
    this: ControlledCatalogueStore,
    change: ProjectionChange
  ): Effect.fn.Return<ProjectionOutcome> {
    if (change._tag === 'AssetColorsMeasured' && !compatibleMeasurements(change)) {
      return { _tag: 'Rejected', reason: 'incompatible-color-measurements' };
    }
    const now = DateTime.formatIso(yield* DateTime.now);
    switch (change._tag) {
      case 'AssetCapabilitiesAnnounced': {
        const existing = this.assets.get(change.snapshot.assetId);
        if (existing?.kind === 'ended') return { _tag: 'Ignored' };
        if (change.snapshot.terminal) {
          this.markAssetEnded(change.snapshot.assetId, now);
          for (const [id, record] of this.wallpapers) {
            if (record.kind === 'live' && record.assetId === change.snapshot.assetId) {
              this.wallpapers.set(id, { kind: 'tombstone', storedAt: now });
            }
          }
          for (const [id, item] of this.directWallpapers) {
            if (item.asset.id === change.snapshot.assetId) this.directWallpapers.delete(id);
          }
          return { _tag: 'Completed' };
        }
        const revision = BigInt(change.snapshot.revision);
        if (existing?.kind === 'live' && existing.revision >= revision) {
          return { _tag: 'Ignored' };
        }
        this.assets.set(change.snapshot.assetId, {
          kind: 'live',
          revision,
          capabilities: expandAssetCapabilities(change.snapshot),
          announcedAt: change.occurrence.occurredAt,
        });
        return { _tag: 'Completed' };
      }
      case 'AssetColorsMeasured': {
        if (this.assets.get(change.assetId)?.kind === 'ended') return { _tag: 'Ignored' };
        const key = `${change.assetId}:${change.sourceId}`;
        const existing = this.colors.get(key);
        if (existing !== undefined && existing.revision >= change.revision) {
          return { _tag: 'Ignored' };
        }
        this.colors.set(key, {
          revision: change.revision,
          descriptor: change.descriptor,
          measuredAt: change.occurrence.occurredAt,
        });
        return { _tag: 'Completed' };
      }
      case 'WallpaperDeleted': {
        const current = this.wallpapers.get(change.wallpaperId);
        if (current?.kind === 'tombstone') return { _tag: 'Ignored' };
        this.directWallpapers.delete(change.wallpaperId);
        this.markAssetEnded(change.assetId, now);
        this.wallpapers.set(change.wallpaperId, { kind: 'tombstone', storedAt: now });
        return { _tag: 'Completed' };
      }
      case 'WallpaperPublished': {
        const current = this.wallpapers.get(change.wallpaperId);
        if (current?.kind === 'tombstone') return { _tag: 'Ignored' };
        if (current?.kind === 'live' && current.version >= change.version) {
          return { _tag: 'Ignored' };
        }
        if (this.assets.get(change.assetId)?.kind === 'ended') return { _tag: 'Ignored' };
        this.wallpapers.set(change.wallpaperId, {
          kind: 'live',
          wallpaperId: change.wallpaperId,
          version: change.version,
          profileId: change.profileId,
          assetId: change.assetId,
          sourceId: change.sourceId,
          uploadedAt: change.occurrence.occurredAt,
        });
        return { _tag: 'Completed' };
      }
      case 'ProfilePublished': {
        const existing = this.profileRecords.get(change.profile.id);
        if (profileVersion(existing) >= change.profile.version) return { _tag: 'Ignored' };
        this.profileRecords.set(change.profile.id, { kind: 'live', profile: change.profile });
        return { _tag: 'Completed' };
      }
      case 'ProfileDeleted': {
        const existing = this.profileRecords.get(change.profileId);
        if (profileVersion(existing) >= change.version) return { _tag: 'Ignored' };
        this.profileRecords.set(change.profileId, {
          kind: 'tombstone',
          version: change.version,
          storedAt: now,
        });
        return { _tag: 'Completed' };
      }
    }
  });

  readonly sweepTombstones = Effect.fn('test.catalogue.sweep')(function* (
    this: ControlledCatalogueStore
  ) {
    const { tombstonesBefore, endedAssetsBefore } = tombstoneCutoffs(yield* DateTime.now);
    return (
      (yield* this.removeStoredUntil(tombstonesBefore)) +
      (yield* this.removeEndedAssetsUntil(endedAssetsBefore))
    );
  });

  removeStoredUntil(instant: string) {
    return Effect.sync(() => {
      let removed = 0;
      for (const [id, record] of this.wallpapers) {
        if (record.kind === 'tombstone' && record.storedAt <= instant) {
          this.wallpapers.delete(id);
          removed++;
        }
      }
      for (const [id, record] of this.profileRecords) {
        if (record.kind === 'tombstone' && record.storedAt <= instant) {
          this.profileRecords.delete(id);
          removed++;
        }
      }
      return removed;
    });
  }

  removeEndedAssetsUntil(instant: string) {
    return Effect.sync(() => {
      let removed = 0;
      for (const [id, record] of this.assets) {
        if (record.kind === 'ended' && record.storedAt <= instant) {
          this.assets.delete(id);
          removed++;
        }
      }
      return removed;
    });
  }

  search(selection: SearchSelection) {
    this.selections.push(selection);
    if (this.responseOverride !== undefined) return this.read(this.responseOverride);

    const candidates = this.allDeliverableWallpapers().filter(
      ({ profileId }) => selection.profileId === undefined || profileId === selection.profileId
    );
    return this.read(
      selection.color === undefined
        ? pageWallpapers(candidates, selection)
        : rankWallpapers(this.measuredAmong(candidates), selection.color, selection)
    );
  }

  readonly searchProfiles = Effect.fnUntraced(function* (
    this: ControlledCatalogueStore,
    selection: ProfileSearchSelection
  ) {
    this.profileSelections.push(selection);
    if (this.profileResponseOverride !== undefined) {
      return yield* this.read(this.profileResponseOverride);
    }

    const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
    return yield* this.read(pageProfiles(this.liveProfiles(), selection, nowMs));
  });

  wallpaper(id: string) {
    return this.read(this.resolveWallpaper(id));
  }

  profile(id: string) {
    const record = this.profileRecords.get(id);
    return this.read(record?.kind === 'live' ? record.profile : null);
  }

  readonly profileByHandle = Effect.fnUntraced(function* (
    this: ControlledCatalogueStore,
    handle: string
  ) {
    const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
    return yield* this.read(resolveHandle(this.liveProfiles(), handle, nowMs));
  });

  profiles(ids: string[]) {
    return this.read(
      ids.map((id) => {
        const record = this.profileRecords.get(id);
        return record?.kind === 'live' ? record.profile : null;
      })
    );
  }

  private resolveWallpaper(id: string): Wallpaper | null {
    const direct = this.directWallpapers.get(id);
    if (direct) return direct;
    const record = this.wallpapers.get(id);
    if (record?.kind !== 'live') return null;
    const asset = this.assets.get(record.assetId);
    if (asset?.kind !== 'live' || asset.capabilities.length === 0) return null;
    const colors = this.colors.get(`${record.assetId}:${record.sourceId}`);
    return {
      wallpaperId: record.wallpaperId,
      profileId: record.profileId,
      asset: { id: record.assetId, capabilities: asset.capabilities },
      uploadedAt: record.uploadedAt,
      updatedAt: latest(record.uploadedAt, asset.announcedAt, colors?.measuredAt),
    };
  }

  private allDeliverableWallpapers(): Wallpaper[] {
    const byId = new Map<string, Wallpaper>(this.directWallpapers);
    for (const id of this.wallpapers.keys()) {
      const resolved = this.resolveWallpaper(id);
      if (resolved) byId.set(id, resolved);
    }
    return [...byId.values()];
  }

  private measuredAmong(candidates: readonly Wallpaper[]): MeasuredWallpaper[] {
    return candidates.flatMap((wallpaper) => {
      const record = this.wallpapers.get(wallpaper.wallpaperId);
      if (record?.kind !== 'live') return [];
      const measured = this.colors.get(`${record.assetId}:${record.sourceId}`);
      return measured ? [{ wallpaper, descriptor: measured.descriptor }] : [];
    });
  }

  private liveProfiles(): Profile[] {
    const result: Profile[] = [];
    for (const record of this.profileRecords.values()) {
      if (record.kind === 'live') result.push(record.profile);
    }
    return result;
  }

  private read<T>(value: T): Effect.Effect<T, CatalogueUnavailable> {
    return this.unavailable
      ? Effect.fail(new CatalogueUnavailable({ cause: 'controlled outage' }))
      : Effect.succeed(value);
  }
}
