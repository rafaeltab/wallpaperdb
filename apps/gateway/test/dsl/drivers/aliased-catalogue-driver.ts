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

export class AliasedCatalogueDriver<D extends CatalogueDomainDriver = CatalogueDomainDriver>
  implements CatalogueDomainDriver
{
  readonly kind: CatalogueDriverKind;
  private readonly publishedHandles = new Set<string>();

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
    this.publishedHandles.add(this.aliases.unaliasHandle(physicalHandle));
    const physicalAliases = profile.aliases?.map((alias) => {
      const physicalAlias = this.aliases.handle(alias.handle);
      this.publishedHandles.add(this.aliases.unaliasHandle(physicalAlias));
      return { ...alias, handle: physicalAlias };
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

  private aliasProfileSearchQuery(rawQuery: string): {
    readonly physicalQuery: string;
    readonly scoped: boolean;
  } {
    const match = PROFILE_SEARCH_QUERY_PARTS.exec(rawQuery);
    const leading = match?.[1] ?? '';
    const core = match?.[2] ?? rawQuery;
    const trailing = match?.[3] ?? '';
    if (core.length === 0 || core.length > MAX_PROFILE_SEARCH_QUERY_LENGTH) {
      return { physicalQuery: rawQuery, scoped: true };
    }
    if (core.toLowerCase().startsWith(this.aliases.prefix)) {
      return { physicalQuery: rawQuery, scoped: true };
    }
    const normalized = core.toLowerCase();
    const matchesPublishedHandle = [...this.publishedHandles].some((handle) =>
      handle.startsWith(normalized)
    );
    return matchesPublishedHandle
      ? { physicalQuery: `${leading}${this.aliases.prefix}-${core}${trailing}`, scoped: true }
      : { physicalQuery: rawQuery, scoped: false };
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
    const { physicalQuery, scoped } = this.aliasProfileSearchQuery(query.query);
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
