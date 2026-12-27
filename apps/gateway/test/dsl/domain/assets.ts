import type { AssetCapabilities } from '@wallpaperdb/events';
import type { AssetSnapshot } from '../../../src/capabilities/projection/index.js';

export type AssetDeliveryCapabilities = Pick<
  AssetCapabilities,
  'nativeCoverage' | 'limits' | 'capabilities'
>;

export const defaultOutputLimits: AssetDeliveryCapabilities['limits'][number] = {
  maxWidth: 7680,
  maxHeight: 7680,
  maxPixels: 33177600,
  maxAnimationFrames: 10000,
  maxAnimationPixels: 50000000,
  maxOutputBytes: 67108864,
  fits: ['inside', 'contain', 'cover', 'fill'],
};

const qualifiedOutputLimits: AssetDeliveryCapabilities['limits'][number] = {
  maxWidth: 4096,
  maxHeight: 4096,
  maxPixels: 16777216,
  maxAnimationFrames: 1,
  maxAnimationPixels: 16777216,
  maxOutputBytes: 5368709120,
  fits: ['inside', 'cover'],
};

export const originalOnlyDelivery: AssetDeliveryCapabilities = {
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

export const emptyDelivery: AssetDeliveryCapabilities = {
  nativeCoverage: [],
  limits: [],
  capabilities: [],
};

export const qualifiedDelivery: AssetDeliveryCapabilities = {
  nativeCoverage: [
    { width: 1600, height: 900 },
    { width: 3200, height: 1800 },
  ],
  limits: [qualifiedOutputLimits],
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
    ...originalOnlyDelivery.capabilities,
  ],
};

export function buildAssetSnapshot(
  options: {
    assetId?: string;
    revision?: string;
    terminal?: boolean;
    capabilities?: AssetSnapshot['capabilities'];
    nativeCoverage?: AssetSnapshot['nativeCoverage'];
    limits?: AssetSnapshot['limits'];
  } = {}
): AssetSnapshot {
  const terminal = options.terminal ?? false;
  return {
    assetId: options.assetId ?? 'asset_pic',
    revision: options.revision ?? '1',
    terminal,
    nativeCoverage: terminal ? [] : (options.nativeCoverage ?? [{ width: 512, height: 512 }]),
    limits: terminal ? [] : (options.limits ?? [defaultOutputLimits]),
    capabilities: terminal ? [] : (options.capabilities ?? []),
  };
}

export function deliverableAssetDocument(id: string, width = 1920, height = 1080) {
  const snapshot = {
    ...originalOnlyDelivery,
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
