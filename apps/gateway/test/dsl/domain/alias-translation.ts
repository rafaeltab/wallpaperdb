import type {
  Profile,
  SearchSelection,
  Wallpaper,
} from '../../../src/capabilities/catalogue/index.js';
import type { ProjectionChange } from '../../../src/capabilities/projection/index.js';
import type { ObservedProfile } from '../protocols/catalogue-protocol.js';
import type { AliasScope } from './aliases.js';

function aliasProfile(aliases: AliasScope, profile: Profile): Profile {
  return {
    ...profile,
    id: aliases.profile(profile.id),
    handle: aliases.handle(profile.handle),
    pictureAssetId: profile.pictureAssetId && aliases.asset(profile.pictureAssetId),
    ...(profile.aliases && {
      aliases: profile.aliases.map((alias) => ({ ...alias, handle: aliases.handle(alias.handle) })),
    }),
  };
}

export function unaliasProfile<P extends ObservedProfile>(aliases: AliasScope, profile: P): P {
  return {
    ...profile,
    id: aliases.unaliasProfile(profile.id),
    handle: aliases.unaliasHandle(profile.handle),
    pictureAssetId: profile.pictureAssetId && aliases.unaliasAsset(profile.pictureAssetId),
    ...(profile.aliases && {
      aliases: profile.aliases.map((alias) => ({
        ...alias,
        handle: aliases.unaliasHandle(alias.handle),
      })),
    }),
  };
}

export function unaliasWallpaper(aliases: AliasScope, wallpaper: Wallpaper): Wallpaper {
  return {
    ...wallpaper,
    wallpaperId: aliases.unaliasWallpaper(wallpaper.wallpaperId),
    profileId: aliases.unaliasProfile(wallpaper.profileId),
    asset: { ...wallpaper.asset, id: aliases.unaliasAsset(wallpaper.asset.id) },
  };
}

export function aliasContributor<Query extends Pick<SearchSelection, 'profileId'>>(
  aliases: AliasScope,
  query: Query
): Query {
  return query.profileId === undefined
    ? query
    : { ...query, profileId: aliases.profile(query.profileId) };
}

export function aliasChange(aliases: AliasScope, change: ProjectionChange): ProjectionChange {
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
      return { ...change, occurrence, profile: aliasProfile(aliases, change.profile) };
    case 'ProfileDeleted':
      return { ...change, occurrence, profileId: aliases.profile(change.profileId) };
  }
}
