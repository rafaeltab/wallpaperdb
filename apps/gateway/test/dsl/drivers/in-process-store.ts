import { DateTime, Effect } from 'effect';
import {
  type AssetCapability,
  type CatalogueRead,
  CatalogueUnavailable,
  type CursorValue,
  type Profile,
  type ProfileSearchBatch,
  type ProfileSearchSelection,
  type SearchBatch,
  type SearchSelection,
  type Wallpaper,
} from '../../../src/capabilities/catalogue/index.js';
import type {
  AssetSnapshot,
  ProjectionChange,
  ProjectionStore,
  ProjectionWrite,
} from '../../../src/capabilities/projection/index.js';
import type { TombstoneStore } from '../../../src/capabilities/tombstones/index.js';

interface LiveWallpaperRecord {
  readonly kind: 'live';
  readonly wallpaperId: string;
  readonly version: number;
  readonly profileId: string;
  readonly assetId: string;
  readonly sourceId: string;
  readonly uploadedAt: string;
  readonly updatedAt: string;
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

function compareCodeUnits(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function compareWallpaperIds(left: string, right: string, sortOrder: 'asc' | 'desc'): number {
  const order = compareCodeUnits(left, right);
  return sortOrder === 'asc' ? order : -order;
}

function matchesSearchAfterId(
  id: string,
  searchAfter: readonly CursorValue[] | undefined,
  sortOrder: 'asc' | 'desc'
): boolean {
  if (!searchAfter || searchAfter.length === 0) return true;
  const cursorId = searchAfter.at(-1);
  if (typeof cursorId !== 'string') return true;
  return sortOrder === 'asc' ? id > cursorId : id < cursorId;
}

function matchesColorSearchAfter(
  score: number,
  id: string,
  searchAfter: readonly CursorValue[] | undefined,
  sortOrder: 'asc' | 'desc'
): boolean {
  if (searchAfter?.length !== 2) return true;
  const [afterScore, afterId] = searchAfter;
  if (typeof afterScore !== 'number' || typeof afterId !== 'string') return true;
  if (sortOrder === 'desc') {
    return score < afterScore || (score === afterScore && id > afterId);
  }
  return score > afterScore || (score === afterScore && id < afterId);
}

function profileSearchRank(profile: Profile, query: string, nowMs: number): number | undefined {
  const normalized = query.toLowerCase();
  const handle = profile.handle.toLowerCase();
  const displayName = profile.displayName.toLowerCase();
  const activeAliases = (profile.aliases ?? [])
    .filter(
      (alias) =>
        !alias.expiresAt || DateTime.toEpochMillis(DateTime.makeUnsafe(alias.expiresAt)) > nowMs
    )
    .map((alias) => alias.handle.toLowerCase());

  if (handle === normalized) return 6;
  if (handle.startsWith(normalized)) return 5;
  if (activeAliases.includes(normalized)) return 4;
  if (activeAliases.some((alias) => alias.startsWith(normalized))) return 3;
  if (displayName.startsWith(normalized)) return 2;
  if (
    handle.includes(normalized) ||
    displayName.includes(normalized) ||
    activeAliases.some((alias) => alias.includes(normalized))
  ) {
    return 1;
  }
  return undefined;
}

export class ControlledCatalogueStore implements CatalogueRead, ProjectionStore, TombstoneStore {
  readonly selections: SearchSelection[] = [];
  readonly profileSelections: ProfileSearchSelection[] = [];
  unavailable = false;

  private responseOverride: SearchBatch | undefined;
  private profileResponseOverride: ProfileSearchBatch | undefined;
  private readonly directWallpapers = new Map<string, Wallpaper>();
  private readonly wallpapers = new Map<string, WallpaperRecord>();
  private readonly assets = new Map<string, AssetRecord>();
  private readonly colors = new Map<string, number>();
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

  readonly apply = Effect.fn('test.catalogue.apply')(function* (
    this: ControlledCatalogueStore,
    change: ProjectionChange
  ): Effect.fn.Return<ProjectionWrite> {
    const now = DateTime.formatIso(yield* DateTime.now);
    switch (change._tag) {
      case 'AssetCapabilitiesAnnounced': {
        const existing = this.assets.get(change.snapshot.assetId);
        if (existing?.kind === 'ended') return { _tag: 'Unchanged' };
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
          return { _tag: 'Applied' };
        }
        const revision = BigInt(change.snapshot.revision);
        if (existing?.kind === 'live' && existing.revision >= revision) {
          return { _tag: 'Unchanged' };
        }
        this.assets.set(change.snapshot.assetId, {
          kind: 'live',
          revision,
          capabilities: expandAssetCapabilities(change.snapshot),
        });
        return { _tag: 'Applied' };
      }
      case 'AssetColorsMeasured': {
        if (this.assets.get(change.assetId)?.kind === 'ended') return { _tag: 'Unchanged' };
        const key = `${change.assetId}:${change.sourceId}`;
        const existingRevision = this.colors.get(key);
        if (existingRevision !== undefined && existingRevision >= change.revision) {
          return { _tag: 'Unchanged' };
        }
        this.colors.set(key, change.revision);
        return { _tag: 'Applied' };
      }
      case 'WallpaperDeleted': {
        const current = this.wallpapers.get(change.wallpaperId);
        if (current?.kind === 'tombstone') return { _tag: 'Unchanged' };
        this.directWallpapers.delete(change.wallpaperId);
        this.markAssetEnded(change.assetId, now);
        this.wallpapers.set(change.wallpaperId, { kind: 'tombstone', storedAt: now });
        return { _tag: 'Applied' };
      }
      case 'WallpaperPublished': {
        const current = this.wallpapers.get(change.wallpaperId);
        if (current?.kind === 'tombstone') return { _tag: 'Unchanged' };
        if (current?.kind === 'live' && current.version >= change.version) {
          return { _tag: 'Unchanged' };
        }
        if (this.assets.get(change.assetId)?.kind === 'ended') return { _tag: 'Unchanged' };
        this.wallpapers.set(change.wallpaperId, {
          kind: 'live',
          wallpaperId: change.wallpaperId,
          version: change.version,
          profileId: change.profileId,
          assetId: change.assetId,
          sourceId: change.sourceId,
          uploadedAt: change.occurrence.occurredAt,
          updatedAt: change.occurrence.occurredAt,
        });
        return { _tag: 'Applied' };
      }
      case 'ProfilePublished': {
        const existing = this.profileRecords.get(change.profile.id);
        if (profileVersion(existing) >= change.profile.version) return { _tag: 'Unchanged' };
        this.profileRecords.set(change.profile.id, { kind: 'live', profile: change.profile });
        return { _tag: 'Applied' };
      }
      case 'ProfileDeleted': {
        const existing = this.profileRecords.get(change.profileId);
        if (profileVersion(existing) >= change.version) return { _tag: 'Unchanged' };
        this.profileRecords.set(change.profileId, {
          kind: 'tombstone',
          version: change.version,
          storedAt: now,
        });
        return { _tag: 'Applied' };
      }
    }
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

    let all = this.allDeliverableWallpapers().filter(
      (item) => selection.profileId === undefined || item.profileId === selection.profileId
    );
    if (selection.color !== undefined) {
      all = all.filter((item) => {
        const record = this.wallpapers.get(item.wallpaperId);
        return record?.kind === 'live' && this.colors.has(`${record.assetId}:${record.sourceId}`);
      });
      const total = all.length;
      const scored = all.map((wallpaper) => ({ wallpaper, score: 1 }));
      scored.sort((left, right) => {
        const scoreDiff =
          selection.sortOrder === 'desc' ? right.score - left.score : left.score - right.score;
        if (scoreDiff !== 0) return scoreDiff;
        return selection.sortOrder === 'desc'
          ? compareCodeUnits(left.wallpaper.wallpaperId, right.wallpaper.wallpaperId)
          : compareCodeUnits(right.wallpaper.wallpaperId, left.wallpaper.wallpaperId);
      });
      const entries = scored
        .filter(({ wallpaper, score }) =>
          matchesColorSearchAfter(
            score,
            wallpaper.wallpaperId,
            selection.searchAfter,
            selection.sortOrder
          )
        )
        .slice(0, selection.size)
        .map(({ wallpaper, score }) => {
          const cursor: CursorValue[] = [score, wallpaper.wallpaperId];
          return { wallpaper, cursor };
        });
      return this.read({ entries, total });
    }

    const total = all.length;
    const sorted = [...all].sort((left, right) =>
      compareWallpaperIds(left.wallpaperId, right.wallpaperId, selection.sortOrder)
    );
    const entries = sorted
      .filter((item) =>
        matchesSearchAfterId(item.wallpaperId, selection.searchAfter, selection.sortOrder)
      )
      .slice(0, selection.size)
      .map((wallpaper) => ({ wallpaper, cursor: [wallpaper.wallpaperId] }));
    return this.read({ entries, total });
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
    const ranked = this.liveProfiles()
      .flatMap((profile) => {
        const rank = profileSearchRank(profile, selection.query, nowMs);
        return rank === undefined ? [] : [{ profile, rank }];
      })
      .sort(
        (left, right) =>
          right.rank - left.rank || compareCodeUnits(left.profile.id, right.profile.id)
      );

    const filtered = ranked.filter(({ profile, rank }) => {
      if (selection.searchAfter?.length !== 2) return true;
      const [afterRank, afterId] = selection.searchAfter;
      if (typeof afterRank !== 'number' || typeof afterId !== 'string') return true;
      return rank < afterRank || (rank === afterRank && profile.id > afterId);
    });

    const entries = filtered.slice(0, selection.size).map(({ profile, rank }) => {
      const cursor: [number, string] = [rank, profile.id];
      return { profile, cursor };
    });
    return yield* this.read({ entries });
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
    const now = DateTime.toEpochMillis(yield* DateTime.now);
    const normalized = handle.toLowerCase();
    const matches = this.liveProfiles().flatMap((profile) => [
      ...(profile.handle.toLowerCase() === normalized
        ? [{ profile, generation: profile.claimGeneration, current: true }]
        : []),
      ...(profile.aliases ?? [])
        .filter(
          (alias) =>
            alias.handle.toLowerCase() === normalized &&
            (!alias.expiresAt || DateTime.toEpochMillis(DateTime.makeUnsafe(alias.expiresAt)) > now)
        )
        .map((alias) => ({ profile, generation: alias.claimGeneration, current: false })),
    ]);
    matches.sort(
      (left, right) =>
        right.generation - left.generation || Number(right.current) - Number(left.current)
    );
    return yield* this.read(matches[0]?.profile ?? null);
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
    return {
      wallpaperId: record.wallpaperId,
      profileId: record.profileId,
      asset: { id: record.assetId, capabilities: asset.capabilities },
      uploadedAt: record.uploadedAt,
      updatedAt: record.updatedAt,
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
