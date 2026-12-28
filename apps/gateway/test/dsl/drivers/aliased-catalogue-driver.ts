import type {
  SearchOutcome,
  SearchProfiles,
  SearchWallpapers,
  Wallpaper,
} from '../../../src/capabilities/catalogue/index.js';
import type { ProjectionChange } from '../../../src/capabilities/projection/index.js';
import {
  aliasChange,
  aliasContributor,
  unaliasProfile,
  unaliasWallpaper,
} from '../domain/alias-translation.js';
import type { AliasScope } from '../domain/aliases.js';
import {
  type CatalogueOutcome,
  mapOutcome,
  type ObservedProfile,
  type ProfileByHandleLookup,
  type ProfileSearchResult,
  type WallpaperWithProfile,
  type WriteResult,
} from '../protocols/catalogue-protocol.js';
import { searchScopedProfiles } from './scoped-profile-search.js';
import type { CatalogueDomainDriver, CatalogueDriverKind } from './types.js';

export class AliasedCatalogueDriver<D extends CatalogueDomainDriver = CatalogueDomainDriver>
  implements CatalogueDomainDriver
{
  readonly kind: CatalogueDriverKind;

  constructor(
    readonly inner: D,
    readonly aliases: AliasScope
  ) {
    this.kind = inner.kind;
  }

  record(change: ProjectionChange): Promise<WriteResult> {
    return this.inner.record(aliasChange(this.aliases, change));
  }

  sweepTombstones(): Promise<number> {
    return this.inner.sweepTombstones();
  }

  async getWallpaper(id: string): Promise<CatalogueOutcome<Wallpaper | null>> {
    return mapOutcome(
      await this.inner.getWallpaper(this.aliases.wallpaper(id)),
      (wallpaper) => wallpaper && unaliasWallpaper(this.aliases, wallpaper)
    );
  }

  async browseWallpapers(query: SearchWallpapers = {}): Promise<CatalogueOutcome<SearchOutcome>> {
    const outcome = await this.inner.browseWallpapers(aliasContributor(this.aliases, query));
    return mapOutcome(outcome, (found) =>
      found._tag === 'Found'
        ? {
            ...found,
            value: {
              ...found.value,
              wallpapers: found.value.wallpapers.map((item) =>
                unaliasWallpaper(this.aliases, item)
              ),
            },
          }
        : found
    );
  }

  async browseWallpapersWithProfiles(
    query: Omit<SearchWallpapers, 'after' | 'before' | 'last'> = {}
  ): Promise<CatalogueOutcome<WallpaperWithProfile[]>> {
    const scopeUnfiltered = query.profileId === undefined && query.first !== undefined;
    const innerQuery = scopeUnfiltered
      ? {
          ...(query.rendition !== undefined ? { rendition: query.rendition } : {}),
          ...(query.color !== undefined ? { color: query.color } : {}),
        }
      : query;
    return mapOutcome(
      await this.inner.browseWallpapersWithProfiles(aliasContributor(this.aliases, innerQuery)),
      (items) => {
        const owned = items
          .filter((item) => this.aliases.ownsWallpaper(item.wallpaperId))
          .map((item) => ({
            wallpaperId: this.aliases.unaliasWallpaper(item.wallpaperId),
            profileId: this.aliases.unaliasProfile(item.profileId),
            profile: item.profile && unaliasProfile(this.aliases, item.profile),
          }));
        return scopeUnfiltered ? owned.slice(0, Math.max(0, query.first ?? 0)) : owned;
      }
    );
  }

  async getProfile(id: string): Promise<CatalogueOutcome<ObservedProfile | null>> {
    return mapOutcome(
      await this.inner.getProfile(this.aliases.profile(id)),
      (profile) => profile && unaliasProfile(this.aliases, profile)
    );
  }

  async getProfileByHandle(handle: string): Promise<CatalogueOutcome<ProfileByHandleLookup>> {
    const outcome = await this.inner.getProfileByHandle(this.aliases.handleQuery(handle));
    return mapOutcome(
      outcome,
      (found) =>
        found && {
          ...found,
          requestedHandle: this.aliases.unaliasHandle(found.requestedHandle),
          canonicalHandle: this.aliases.unaliasHandle(found.canonicalHandle),
          profile: unaliasProfile(this.aliases, found.profile),
        }
    );
  }

  async getProfiles(ids: string[]): Promise<CatalogueOutcome<Array<ObservedProfile | null>>> {
    return mapOutcome(
      await this.inner.getProfiles(ids.map((id) => this.aliases.profile(id))),
      (profiles) => profiles.map((profile) => profile && unaliasProfile(this.aliases, profile))
    );
  }

  async searchProfiles(query: SearchProfiles): Promise<CatalogueOutcome<ProfileSearchResult>> {
    const outcome = await searchScopedProfiles(
      (physical) => this.inner.searchProfiles(physical),
      this.aliases,
      query
    );
    return mapOutcome(outcome, (found) =>
      found._tag === 'Found'
        ? {
            ...found,
            value: {
              ...found.value,
              profiles: found.value.profiles.map((profile) =>
                unaliasProfile(this.aliases, profile)
              ),
            },
          }
        : found
    );
  }
}
