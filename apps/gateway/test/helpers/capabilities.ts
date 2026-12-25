import type { AssetCapabilities } from '@wallpaperdb/events';
import type { ProjectionChange } from '../../src/capabilities/projection/index.js';

const time = '2026-01-01T00:00:00.000Z';

/** Unchanged delivery of one Source about which nothing else is known. */
export const originalOnly: Pick<AssetCapabilities, 'nativeCoverage' | 'limits' | 'capabilities'> = {
  nativeCoverage: [{ width: 1600, height: 900 }],
  limits: [],
  capabilities: [
    {
      kind: 'original-only',
      format: 'png',
      motion: 'static',
      range: null,
      gamut: null,
      depth: null,
      alpha: 'opaque',
      coverage: [{ nativeIndex: 0, limitsIndex: null }],
    },
  ],
};
export const nothing = { nativeCoverage: [], limits: [], capabilities: [] };
export const qualified: typeof originalOnly = {
  nativeCoverage: [
    { width: 1600, height: 900 },
    { width: 3200, height: 1800 },
  ],
  limits: [
    {
      maxWidth: 4096,
      maxHeight: 4096,
      maxPixels: 16777216,
      maxAnimationFrames: 1,
      maxAnimationPixels: 16777216,
      maxOutputBytes: 5368709120,
      fits: ['inside', 'cover'],
    },
  ],
  capabilities: [
    {
      kind: 'qualified',
      format: 'webp',
      motion: 'static',
      range: 'sdr',
      gamut: 'srgb',
      depth: { kind: 'single', bits: 8 },
      alpha: 'opaque',
      coverage: [
        { nativeIndex: 1, limitsIndex: 0 },
        { nativeIndex: 0, limitsIndex: 0 },
      ],
    },
    ...originalOnly.capabilities,
  ],
};

export function announced(
  assetId: string,
  revision: string,
  delivery: typeof originalOnly | 'terminal' = originalOnly,
  occurredAt = time
): Extract<ProjectionChange, { _tag: 'AssetCapabilitiesAnnounced' }> {
  const terminal = delivery === 'terminal';
  return {
    _tag: 'AssetCapabilitiesAnnounced',
    snapshot: { assetId, revision, terminal, ...(terminal ? nothing : delivery) },
    occurrence: {
      source: 'https://wallpaperdb/asset',
      id: `announced-${assetId}-${revision}`,
      occurredAt,
    },
  };
}

export function published(
  wallpaperId: string,
  occurredAt = time,
  version = 1
): Extract<ProjectionChange, { _tag: 'WallpaperPublished' }> {
  return {
    _tag: 'WallpaperPublished',
    wallpaperId,
    version,
    profileId: `owner-${wallpaperId}`,
    assetId: `asset-${wallpaperId}`,
    sourceId: `source-${wallpaperId}`,
    occurrence: {
      source: 'https://wallpaperdb/wallpaper',
      id: `published-${wallpaperId}`,
      occurredAt,
    },
  };
}

export function deliverableAssetDocument(id: string, width = 1920, height = 1080) {
  const snapshot = {
    ...originalOnly,
    assetId: `asset-${id}`,
    revision: '1',
    terminal: false,
    nativeCoverage: [{ width, height }],
  };
  return {
    assetId: snapshot.assetId,
    deliverable: true,
    revision: '1',
    snapshot,
    outputs: [
      {
        format: 'png',
        motion: 'static',
        range: null,
        alpha: 'opaque',
        width,
        height,
        aspectRatio: width / height,
      },
    ],
  };
}

export function deleted(
  wallpaperId: string
): Extract<ProjectionChange, { _tag: 'WallpaperDeleted' }> {
  return {
    _tag: 'WallpaperDeleted',
    wallpaperId,
    assetId: `asset-${wallpaperId}`,
    occurrence: {
      source: 'https://wallpaperdb/wallpaper',
      id: `deleted-${wallpaperId}`,
      occurredAt: time,
    },
  };
}
