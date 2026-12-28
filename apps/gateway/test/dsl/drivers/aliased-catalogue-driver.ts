import type {
  Profile,
  ProfileSearchOutcome,
  SearchOutcome,
  SearchProfiles,
  SearchWallpapers,
  Wallpaper,
} from '../../../src/capabilities/catalogue/index.js';
import type { ProjectionChange } from '../../../src/capabilities/projection/index.js';
import type { AliasScope } from '../domain/aliases.js';
import {
  type CatalogueOutcome,
  mapOutcome,
  type ProfileByHandleLookup,
} from '../protocols/catalogue-protocol.js';
import type { ProjectionResult } from '../protocols/projection-protocol.js';
import { searchScopedProfiles } from './scoped-profile-search.js';
import type { CatalogueDomainDriver, CatalogueDriverKind } from './types.js';

/** Gives each test its own logical names on a catalogue it shares with other tests. */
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

  private aliasProfile(profile: Profile): Profile {
    return {
      ...profile,
      id: this.aliases.profile(profile.id),
      handle: this.aliases.handle(profile.handle),
      pictureAssetId: profile.pictureAssetId && this.aliases.asset(profile.pictureAssetId),
      ...(profile.aliases && {
        aliases: profile.aliases.map((alias) => ({
          ...alias,
          handle: this.aliases.handle(alias.handle),
        })),
      }),
    };
  }

  private unaliasProfile(profile: Profile): Profile {
    return {
      ...profile,
      id: this.aliases.unaliasProfile(profile.id),
      handle: this.aliases.unaliasHandle(profile.handle),
      pictureAssetId: profile.pictureAssetId && this.aliases.unaliasAsset(profile.pictureAssetId),
      ...(profile.aliases && {
        aliases: profile.aliases.map((alias) => ({
          ...alias,
          handle: this.aliases.unaliasHandle(alias.handle),
        })),
      }),
    };
  }

  private unaliasWallpaper(wallpaper: Wallpaper): Wallpaper {
    return {
      ...wallpaper,
      wallpaperId: this.aliases.unaliasWallpaper(wallpaper.wallpaperId),
      profileId: this.aliases.unaliasProfile(wallpaper.profileId),
      asset: { ...wallpaper.asset, id: this.aliases.unaliasAsset(wallpaper.asset.id) },
    };
  }

  private aliasChange(change: ProjectionChange): ProjectionChange {
    const { aliases } = this;
    const occurrence = { ...change.occurrence, id: aliases.event(change.occurrence.id) };
    switch (change._tag) {
      case 'WallpaperPublished':
        return {
          ...change,
          occurrence,
          wallpaperId: aliases.wallpaper(change.wallpaperId),
          profileId: aliases.profile(change.profileId),
          assetId: aliases.asset(change.assetId),
          sourceId: aliases.source(change.sourceId),
        };
      case 'WallpaperDeleted':
        return {
          ...change,
          occurrence,
          wallpaperId: aliases.wallpaper(change.wallpaperId),
          assetId: aliases.asset(change.assetId),
        };
      case 'AssetCapabilitiesAnnounced':
        return {
          ...change,
          occurrence,
          snapshot: { ...change.snapshot, assetId: aliases.asset(change.snapshot.assetId) },
        };
      case 'AssetColorsMeasured':
        return {
          ...change,
          occurrence,
          assetId: aliases.asset(change.assetId),
          sourceId: aliases.source(change.sourceId),
        };
      case 'ProfilePublished':
        return { ...change, occurrence, profile: this.aliasProfile(change.profile) };
      case 'ProfileDeleted':
        return { ...change, occurrence, profileId: aliases.profile(change.profileId) };
    }
  }

  record(change: ProjectionChange): Promise<ProjectionResult> {
    return this.inner.record(this.aliasChange(change));
  }

  sweepTombstones(): Promise<number> {
    return this.inner.sweepTombstones();
  }

  async getWallpaper(id: string): Promise<CatalogueOutcome<Wallpaper | null>> {
    return mapOutcome(
      await this.inner.getWallpaper(this.aliases.wallpaper(id)),
      (wallpaper) => wallpaper && this.unaliasWallpaper(wallpaper)
    );
  }

  async browseWallpapers(query: SearchWallpapers = {}): Promise<CatalogueOutcome<SearchOutcome>> {
    const outcome = await this.inner.browseWallpapers({
      ...query,
      ...(query.profileId !== undefined && { profileId: this.aliases.profile(query.profileId) }),
    });
    return mapOutcome(outcome, (found) =>
      found._tag === 'Found'
        ? {
            ...found,
            value: {
              ...found.value,
              wallpapers: found.value.wallpapers.map((item) => this.unaliasWallpaper(item)),
            },
          }
        : found
    );
  }

  async getProfile(id: string): Promise<CatalogueOutcome<Profile | null>> {
    return mapOutcome(
      await this.inner.getProfile(this.aliases.profile(id)),
      (profile) => profile && this.unaliasProfile(profile)
    );
  }

  async getProfileByHandle(handle: string): Promise<CatalogueOutcome<ProfileByHandleLookup>> {
    const alreadyPhysical =
      handle === '' || handle.toLowerCase().startsWith(`${this.aliases.prefix}-`);
    const outcome = await this.inner.getProfileByHandle(
      alreadyPhysical ? handle : this.aliases.handleQuery(handle)
    );
    return mapOutcome(
      outcome,
      (found) =>
        found && {
          ...found,
          requestedHandle: this.aliases.unaliasHandle(found.requestedHandle),
          canonicalHandle: this.aliases.unaliasHandle(found.canonicalHandle),
          profile: this.unaliasProfile(found.profile),
        }
    );
  }

  async getProfiles(ids: string[]): Promise<CatalogueOutcome<Array<Profile | null>>> {
    return mapOutcome(
      await this.inner.getProfiles(ids.map((id) => this.aliases.profile(id))),
      (profiles) => profiles.map((profile) => profile && this.unaliasProfile(profile))
    );
  }

  async searchProfiles(query: SearchProfiles): Promise<CatalogueOutcome<ProfileSearchOutcome>> {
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
              profiles: found.value.profiles.map((profile) => this.unaliasProfile(profile)),
            },
          }
        : found
    );
  }
}
