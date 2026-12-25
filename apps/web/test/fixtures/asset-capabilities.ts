import type { DetailedAssetCapability } from '@/lib/graphql/types';

type Size = { readonly width: number; readonly height: number };
type Limits = NonNullable<DetailedAssetCapability['coverage'][number]['limits']>;

const limits: Limits = {
  maxWidth: 8192,
  maxHeight: 8192,
  maxPixels: 33554432,
  fits: ['INSIDE', 'CONTAIN', 'COVER', 'FILL'],
};

export const bits = (value: number): DetailedAssetCapability['depth'] => ({
  kind: 'SINGLE',
  bits: value,
  baseBits: null,
  mapBits: null,
});

/** An output that Asset can transform to. An opaque, still 8-bit SDR sRGB one by default. */
export const qualified = (
  format: DetailedAssetCapability['format'],
  natives: readonly Size[],
  facts: Partial<DetailedAssetCapability> = {},
  changedLimits: Partial<Limits> = {}
): DetailedAssetCapability => ({
  kind: 'QUALIFIED',
  format,
  motion: 'STATIC',
  range: 'SDR',
  gamut: 'SRGB',
  depth: bits(8),
  alpha: 'OPAQUE',
  coverage: natives.map((native) => ({ ...native, limits: { ...limits, ...changedLimits } })),
  ...facts,
});

/** An original with unknown colors, which Asset delivers unchanged. */
export const originalOnly = (
  format: DetailedAssetCapability['format'],
  natives: readonly Size[]
): DetailedAssetCapability => ({
  kind: 'ORIGINAL_ONLY',
  format,
  motion: null,
  range: null,
  gamut: null,
  depth: null,
  alpha: null,
  coverage: natives.map((native) => ({ ...native, limits: null })),
});
