import type { Profile, Wallpaper } from '../../../src/capabilities/catalogue/index.js';

export const DEFAULT_TIMESTAMP = '2026-01-01T00:00:00.000Z';

export function buildWallpaper(id: string, overrides: Partial<Wallpaper> = {}): Wallpaper {
  return {
    wallpaperId: id,
    profileId: 'profile_one',
    asset: {
      id: `asset_${id}`,
      capabilities: [
        {
          kind: 'original-only',
          format: 'png',
          motion: 'static',
          range: null,
          gamut: null,
          depth: null,
          alpha: 'opaque',
          coverage: [{ width: 1600, height: 900, limits: null }],
        },
      ],
    },
    uploadedAt: DEFAULT_TIMESTAMP,
    updatedAt: DEFAULT_TIMESTAMP,
    ...overrides,
  };
}

export function buildProfile(id: string, handle = id, overrides: Partial<Profile> = {}): Profile {
  return {
    id,
    handle,
    displayName: 'Artist',
    biographyMarkdown: '',
    pictureAssetId: null,
    version: 1,
    claimGeneration: 1,
    createdAt: DEFAULT_TIMESTAMP,
    updatedAt: DEFAULT_TIMESTAMP,
    ...overrides,
  };
}

export function buildVersionedProfile(
  id: string,
  version: number,
  overrides: Partial<Profile> = {}
): Profile {
  return {
    id,
    displayName: `Name of ${id}`,
    handle: `handle-${id}`,
    claimGeneration: 1,
    biographyMarkdown: 'A biography',
    pictureAssetId: null,
    version,
    createdAt: DEFAULT_TIMESTAMP,
    updatedAt: DEFAULT_TIMESTAMP,
    ...overrides,
  };
}
