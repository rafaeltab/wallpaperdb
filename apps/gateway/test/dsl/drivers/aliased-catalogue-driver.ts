import type {
  Profile,
  ProfileSearchOutcome,
  SearchOutcome,
  SearchProfiles,
  SearchWallpapers,
  Wallpaper,
} from '../../../src/capabilities/catalogue/index.js';
import type { ProjectionChange } from '../../../src/capabilities/projection/index.js';
import { type AliasScope, createAliasScope } from '../domain/aliases.js';
import type { AssetDeliveryCapabilities } from '../domain/assets.js';
import type { CatalogueOutcome, ProfileByHandleLookup } from '../protocols/catalogue-protocol.js';
import type { ProjectionResult } from '../protocols/projection-protocol.js';
import type {
  CatalogueDomainDriver,
  CatalogueDriverKind,
  DeleteWallpaperOptions,
  EventOccurrenceOptions,
  MeasureColorsOptions,
  PublishWallpaperOptions,
} from './types.js';

const PROFILE_SEARCH_QUERY_PARTS = /^(\s*@?\s*)(.*?)(\s*)$/;
const MAX_PROFILE_SEARCH_QUERY_LENGTH = 100;
const DEFAULT_PROFILE_PAGE_SIZE = 10;

interface PublishedProfileMetadata {
  readonly handles: readonly string[];
  readonly displayName: string;
}

interface MergedProfileCursor {
  readonly normalizedQuery: string;
  readonly afterProfileId: string;
}

export class AliasedCatalogueDriver<D extends CatalogueDomainDriver = CatalogueDomainDriver>
  implements CatalogueDomainDriver
{
  readonly kind: CatalogueDriverKind;
  private readonly publishedHandles = new Map<string, string>();
  private readonly publishedProfiles = new Map<string, PublishedProfileMetadata>();
  private readonly mergedCursors = new Map<string, MergedProfileCursor>();
  private nextMergedCursor = 0;

  constructor(
    readonly inner: D,
    readonly aliases: AliasScope = createAliasScope()
  ) {
    this.kind = inner.kind;
  }

  private aliasEventOptions(options?: EventOccurrenceOptions): EventOccurrenceOptions | undefined {
    if (!options) return undefined;
    return {
      ...options,
      ...(options.eventId !== undefined ? { eventId: this.aliases.event(options.eventId) } : {}),
    };
  }

  private aliasProfile(profile: Profile): Profile {
    const physicalHandle = this.aliases.handle(profile.handle);
    const logicalHandle = this.aliases.unaliasHandle(physicalHandle);
    this.publishedHandles.set(logicalHandle, physicalHandle);
    const logicalHandles = [logicalHandle];
    const physicalAliases = profile.aliases?.map((alias) => {
      const physicalAlias = this.aliases.handle(alias.handle);
      const logicalAlias = this.aliases.unaliasHandle(physicalAlias);
      this.publishedHandles.set(logicalAlias, physicalAlias);
      logicalHandles.push(logicalAlias);
      return { ...alias, handle: physicalAlias };
    });
    this.publishedProfiles.set(profile.id, {
      handles: logicalHandles,
      displayName: profile.displayName.toLowerCase(),
    });
    return {
      ...profile,
      id: this.aliases.profile(profile.id),
      handle: physicalHandle,
      pictureAssetId:
        profile.pictureAssetId === null ? null : this.aliases.asset(profile.pictureAssetId),
      ...(physicalAliases !== undefined ? { aliases: physicalAliases } : {}),
    };
  }

  private unaliasProfile(profile: Profile): Profile {
    return {
      ...profile,
      id: this.aliases.unaliasProfile(profile.id),
      handle: this.aliases.unaliasHandle(profile.handle),
      pictureAssetId:
        profile.pictureAssetId === null ? null : this.aliases.unaliasAsset(profile.pictureAssetId),
      ...(profile.aliases !== undefined
        ? {
            aliases: profile.aliases.map((alias) => ({
              ...alias,
              handle: this.aliases.unaliasHandle(alias.handle),
            })),
          }
        : {}),
    };
  }

  private unaliasWallpaper(wallpaper: Wallpaper): Wallpaper {
    return {
      ...wallpaper,
      wallpaperId: this.aliases.unaliasWallpaper(wallpaper.wallpaperId),
      profileId: this.aliases.unaliasProfile(wallpaper.profileId),
      asset: {
        ...wallpaper.asset,
        id: this.aliases.unaliasAsset(wallpaper.asset.id),
      },
    };
  }

  private aliasChange(change: ProjectionChange): ProjectionChange {
    const occurrence = {
      ...change.occurrence,
      id: this.aliases.event(change.occurrence.id),
    };
    switch (change._tag) {
      case 'WallpaperPublished':
        return {
          ...change,
          wallpaperId: this.aliases.wallpaper(change.wallpaperId),
          profileId: this.aliases.profile(change.profileId),
          assetId: this.aliases.asset(change.assetId),
          sourceId: this.aliases.source(change.sourceId),
          occurrence,
        };
      case 'WallpaperDeleted':
        return {
          ...change,
          wallpaperId: this.aliases.wallpaper(change.wallpaperId),
          assetId: this.aliases.asset(change.assetId),
          occurrence,
        };
      case 'AssetCapabilitiesAnnounced':
        return {
          ...change,
          snapshot: {
            ...change.snapshot,
            assetId: this.aliases.asset(change.snapshot.assetId),
          },
          occurrence,
        };
      case 'AssetColorsMeasured':
        return {
          ...change,
          assetId: this.aliases.asset(change.assetId),
          sourceId: this.aliases.source(change.sourceId),
          occurrence,
        };
      case 'ProfilePublished':
        return {
          ...change,
          profile: this.aliasProfile(change.profile),
          occurrence,
        };
      case 'ProfileDeleted':
        this.publishedProfiles.delete(change.profileId);
        return {
          ...change,
          profileId: this.aliases.profile(change.profileId),
          occurrence,
        };
    }
  }

  record(change: ProjectionChange): Promise<ProjectionResult> {
    return this.inner.record(this.aliasChange(change));
  }

  publishWallpaper(
    wallpaperId: string,
    options?: PublishWallpaperOptions
  ): Promise<ProjectionResult> {
    return this.inner.publishWallpaper(this.aliases.wallpaper(wallpaperId), {
      ...this.aliasEventOptions(options),
      ...(options?.version !== undefined ? { version: options.version } : {}),
      profileId: this.aliases.profile(options?.profileId ?? `owner-${wallpaperId}`),
      assetId: this.aliases.asset(options?.assetId ?? wallpaperId),
      sourceId: this.aliases.source(options?.sourceId ?? wallpaperId),
    });
  }

  deleteWallpaper(
    wallpaperId: string,
    options?: DeleteWallpaperOptions
  ): Promise<ProjectionResult> {
    return this.inner.deleteWallpaper(this.aliases.wallpaper(wallpaperId), {
      ...this.aliasEventOptions(options),
      ...(options?.version !== undefined ? { version: options.version } : {}),
      assetId: this.aliases.asset(options?.assetId ?? wallpaperId),
    });
  }

  announceCapabilities(
    assetId: string,
    revision = '1',
    delivery?: AssetDeliveryCapabilities | 'terminal',
    options?: EventOccurrenceOptions
  ): Promise<ProjectionResult> {
    return this.inner.announceCapabilities(
      this.aliases.asset(assetId),
      revision,
      delivery,
      this.aliasEventOptions(options)
    );
  }

  measureColors(
    assetId: string,
    sourceId: string,
    options?: MeasureColorsOptions
  ): Promise<ProjectionResult> {
    return this.inner.measureColors(this.aliases.asset(assetId), this.aliases.source(sourceId), {
      ...this.aliasEventOptions(options),
      ...(options?.name !== undefined ? { name: options.name } : {}),
      ...(options?.revision !== undefined ? { revision: options.revision } : {}),
      ...(options?.descriptor !== undefined ? { descriptor: options.descriptor } : {}),
    });
  }

  publishProfile(profile: Profile, options?: EventOccurrenceOptions): Promise<ProjectionResult> {
    return this.inner.publishProfile(this.aliasProfile(profile), this.aliasEventOptions(options));
  }

  eraseProfile(
    profileId: string,
    version: number,
    options?: EventOccurrenceOptions
  ): Promise<ProjectionResult> {
    this.publishedProfiles.delete(profileId);
    return this.inner.eraseProfile(
      this.aliases.profile(profileId),
      version,
      this.aliasEventOptions(options)
    );
  }

  sweepTombstones(): Promise<number> {
    return this.inner.sweepTombstones();
  }

  async getWallpaper(id: string): Promise<CatalogueOutcome<Wallpaper | null>> {
    const outcome = await this.inner.getWallpaper(this.aliases.wallpaper(id));
    if (outcome._tag !== 'Ok' || outcome.value === null) return outcome;
    return { _tag: 'Ok', value: this.unaliasWallpaper(outcome.value) };
  }

  async browseWallpapers(query: SearchWallpapers = {}): Promise<CatalogueOutcome<SearchOutcome>> {
    const aliasedQuery: SearchWallpapers =
      query.profileId !== undefined
        ? { ...query, profileId: this.aliases.profile(query.profileId) }
        : query;
    const outcome = await this.inner.browseWallpapers(aliasedQuery);
    if (outcome._tag !== 'Ok' || outcome.value._tag !== 'Found') return outcome;
    return {
      _tag: 'Ok',
      value: {
        _tag: 'Found',
        value: {
          ...outcome.value.value,
          wallpapers: outcome.value.value.wallpapers.map((item) => this.unaliasWallpaper(item)),
        },
      },
    };
  }

  async getProfile(id: string): Promise<CatalogueOutcome<Profile | null>> {
    const outcome = await this.inner.getProfile(this.aliases.profile(id));
    if (outcome._tag !== 'Ok' || outcome.value === null) return outcome;
    return { _tag: 'Ok', value: this.unaliasProfile(outcome.value) };
  }

  async getProfileByHandle(handle: string): Promise<CatalogueOutcome<ProfileByHandleLookup>> {
    const physicalHandle =
      handle.length === 0 || handle.toLowerCase().startsWith(`${this.aliases.prefix}-`)
        ? handle
        : this.aliases.handleQuery(handle);
    const outcome = await this.inner.getProfileByHandle(physicalHandle);
    if (outcome._tag !== 'Ok' || outcome.value === null) return outcome;
    return {
      _tag: 'Ok',
      value: {
        ...outcome.value,
        requestedHandle: this.aliases.unaliasHandle(outcome.value.requestedHandle),
        canonicalHandle: this.aliases.unaliasHandle(outcome.value.canonicalHandle),
        profile: this.unaliasProfile(outcome.value.profile),
      },
    };
  }

  async getProfiles(ids: string[]): Promise<CatalogueOutcome<Array<Profile | null>>> {
    const outcome = await this.inner.getProfiles(ids.map((id) => this.aliases.profile(id)));
    if (outcome._tag !== 'Ok') return outcome;
    return {
      _tag: 'Ok',
      value: outcome.value.map((profile) =>
        profile === null ? null : this.unaliasProfile(profile)
      ),
    };
  }

  private resolveHandleSearchQuery(
    leading: string,
    core: string,
    trailing: string,
    normalized: string
  ): string | undefined {
    const exactPhysical = this.publishedHandles.get(normalized);
    if (exactPhysical !== undefined) {
      const directPhysical = `${this.aliases.prefix}-${normalized}`;
      return exactPhysical === directPhysical
        ? `${leading}${this.aliases.prefix}-${core}${trailing}`
        : `${leading}${exactPhysical}${trailing}`;
    }
    const prefixMatches = [...this.publishedHandles.entries()].filter(([logical]) =>
      logical.startsWith(normalized)
    );
    if (prefixMatches.length === 0) return undefined;
    const directPrefix = `${this.aliases.prefix}-${normalized}`;
    if (prefixMatches.every(([, physical]) => physical.startsWith(directPrefix))) {
      return `${leading}${this.aliases.prefix}-${core}${trailing}`;
    }
    const [single] = prefixMatches;
    return prefixMatches.length === 1 && single
      ? `${leading}${single[1]}${trailing}`
      : `${leading}${this.aliases.prefix}-${core}${trailing}`;
  }

  private hasUnmatchedDisplayNameOverlap(normalized: string): boolean {
    for (const metadata of this.publishedProfiles.values()) {
      const matchedByHandle = metadata.handles.some((handle) => handle.startsWith(normalized));
      if (!matchedByHandle && metadata.displayName.includes(normalized)) {
        return true;
      }
    }
    return false;
  }

  private aliasProfileSearchQuery(rawQuery: string): {
    readonly physicalQuery: string;
    readonly scoped: boolean;
    readonly normalized: string;
    readonly overlappingDisplayName: boolean;
  } {
    const match = PROFILE_SEARCH_QUERY_PARTS.exec(rawQuery);
    const leading = match?.[1] ?? '';
    const core = match?.[2] ?? rawQuery;
    const trailing = match?.[3] ?? '';
    const normalized = core.toLowerCase();
    if (core.length === 0 || core.length > MAX_PROFILE_SEARCH_QUERY_LENGTH) {
      return { physicalQuery: rawQuery, scoped: true, normalized, overlappingDisplayName: false };
    }
    if (normalized.startsWith(this.aliases.prefix)) {
      return { physicalQuery: rawQuery, scoped: true, normalized, overlappingDisplayName: false };
    }
    const handleQuery = this.resolveHandleSearchQuery(leading, core, trailing, normalized);
    if (handleQuery !== undefined) {
      return {
        physicalQuery: handleQuery,
        scoped: true,
        normalized,
        overlappingDisplayName: this.hasUnmatchedDisplayNameOverlap(normalized),
      };
    }
    return { physicalQuery: rawQuery, scoped: false, normalized, overlappingDisplayName: false };
  }

  private async collectAllOwnedProfiles(
    physicalQuery: string
  ): Promise<
    CatalogueOutcome<
      Profile[] | Extract<ProfileSearchOutcome, { _tag: 'InvalidSearch' | 'InvalidCursor' }>
    >
  > {
    const collected: Profile[] = [];
    let cursor: string | undefined;
    while (true) {
      const step = await this.inner.searchProfiles({
        query: physicalQuery,
        first: 50,
        ...(cursor !== undefined ? { after: cursor } : {}),
      });
      if (step._tag !== 'Ok') return step;
      if (step.value._tag !== 'Found') return { _tag: 'Ok', value: step.value };
      const page = step.value.value;
      for (const profile of page.profiles) {
        if (this.aliases.ownsProfile(profile.id)) {
          collected.push(this.unaliasProfile(profile));
        }
      }
      if (
        !page.pageInfo.hasNextPage ||
        page.pageInfo.endCursor === null ||
        page.pageInfo.endCursor === cursor
      ) {
        break;
      }
      cursor = page.pageInfo.endCursor;
    }
    return { _tag: 'Ok', value: collected };
  }

  private createMergedCursor(normalizedQuery: string, afterProfileId: string): string {
    const token = `aliased:${this.aliases.prefix}:${++this.nextMergedCursor}`;
    this.mergedCursors.set(token, { normalizedQuery, afterProfileId });
    return token;
  }

  private async searchOverlappingProfiles(
    handleQuery: string,
    rawQuery: string,
    normalized: string,
    query: SearchProfiles
  ): Promise<CatalogueOutcome<ProfileSearchOutcome>> {
    const mergedCursor =
      query.after !== undefined ? this.mergedCursors.get(query.after) : undefined;
    if (mergedCursor !== undefined && mergedCursor.normalizedQuery !== normalized) {
      return { _tag: 'Ok', value: { _tag: 'InvalidCursor' } };
    }
    // Validate query, page size, and any non-merged cursor against the real catalogue rules.
    const validation = await this.inner.searchProfiles({
      query: handleQuery,
      ...(query.first !== undefined ? { first: query.first } : {}),
      ...(query.after !== undefined && mergedCursor === undefined ? { after: query.after } : {}),
    });
    if (validation._tag !== 'Ok' || validation.value._tag !== 'Found') return validation;

    const handleMatches = await this.collectAllOwnedProfiles(handleQuery);
    if (handleMatches._tag !== 'Ok') return handleMatches;
    if (!Array.isArray(handleMatches.value)) return { _tag: 'Ok', value: handleMatches.value };

    const displayMatches = await this.collectAllOwnedProfiles(rawQuery);
    if (displayMatches._tag !== 'Ok') return displayMatches;
    if (!Array.isArray(displayMatches.value)) return { _tag: 'Ok', value: displayMatches.value };

    const seen = new Set<string>();
    const combined: Profile[] = [];
    for (const profile of [...handleMatches.value, ...displayMatches.value]) {
      if (seen.has(profile.id)) continue;
      seen.add(profile.id);
      combined.push(profile);
    }

    const startIndex =
      mergedCursor !== undefined
        ? (() => {
            const index = combined.findIndex(
              (profile) => profile.id === mergedCursor.afterProfileId
            );
            return index === -1 ? combined.length : index + 1;
          })()
        : 0;
    const limit = query.first ?? DEFAULT_PROFILE_PAGE_SIZE;
    const pageProfiles = combined.slice(startIndex, startIndex + limit);
    const hasNextPage = startIndex + limit < combined.length;
    const firstProfile = pageProfiles[0];
    const lastProfile = pageProfiles.at(-1);

    return {
      _tag: 'Ok',
      value: {
        _tag: 'Found',
        value: {
          profiles: pageProfiles,
          pageInfo: {
            hasNextPage,
            hasPreviousPage: query.after !== undefined,
            startCursor: firstProfile ? this.createMergedCursor(normalized, firstProfile.id) : null,
            endCursor: lastProfile ? this.createMergedCursor(normalized, lastProfile.id) : null,
          },
        },
      },
    };
  }

  private async collectOwnedProfilePage(
    physicalQuery: string,
    query: SearchProfiles
  ): Promise<CatalogueOutcome<ProfileSearchOutcome>> {
    const limit = query.first ?? DEFAULT_PROFILE_PAGE_SIZE;
    const collected: Profile[] = [];
    let startCursor: string | null = null;
    let endCursor: string | null = null;
    let hasNextPage = false;
    let cursor = query.after;

    while (true) {
      const step = await this.inner.searchProfiles({
        query: physicalQuery,
        first: 1,
        ...(cursor !== undefined ? { after: cursor } : {}),
      });
      if (step._tag !== 'Ok' || step.value._tag !== 'Found') return step;
      const page = step.value.value;
      const [profile] = page.profiles;
      if (!profile) break;

      if (this.aliases.ownsProfile(profile.id)) {
        if (collected.length < limit) {
          collected.push(this.unaliasProfile(profile));
          startCursor ??= page.pageInfo.startCursor;
          endCursor = page.pageInfo.endCursor;
        } else {
          hasNextPage = true;
          break;
        }
      }

      if (
        !page.pageInfo.hasNextPage ||
        page.pageInfo.endCursor === null ||
        page.pageInfo.endCursor === cursor
      ) {
        break;
      }
      cursor = page.pageInfo.endCursor;
    }

    return {
      _tag: 'Ok',
      value: {
        _tag: 'Found',
        value: {
          profiles: collected,
          pageInfo: {
            hasNextPage,
            hasPreviousPage: query.after !== undefined,
            startCursor,
            endCursor,
          },
        },
      },
    };
  }

  async searchProfiles(query: SearchProfiles): Promise<CatalogueOutcome<ProfileSearchOutcome>> {
    const { physicalQuery, scoped, normalized, overlappingDisplayName } =
      this.aliasProfileSearchQuery(query.query);
    if (overlappingDisplayName) {
      return this.searchOverlappingProfiles(physicalQuery, query.query, normalized, query);
    }
    const outcome = await this.inner.searchProfiles({ ...query, query: physicalQuery });
    if (outcome._tag !== 'Ok' || outcome.value._tag !== 'Found') return outcome;
    const page = outcome.value.value;
    const allOwned = page.profiles.every((profile) => this.aliases.ownsProfile(profile.id));
    if (scoped || (allOwned && !page.pageInfo.hasNextPage)) {
      return {
        _tag: 'Ok',
        value: {
          _tag: 'Found',
          value: {
            ...page,
            profiles: page.profiles
              .filter((profile) => this.aliases.ownsProfile(profile.id))
              .map((profile) => this.unaliasProfile(profile)),
          },
        },
      };
    }
    return this.collectOwnedProfilePage(physicalQuery, query);
  }

  close(): Promise<void> {
    return Promise.resolve();
  }
}
