import { expect, it } from 'vitest';
import {
  describeCapabilities,
  type InspectedAsset,
  type SupplementaryFacts,
} from '../src/capabilities/inspection/index.js';
import { capabilityTests } from './helpers/tags.js';

const depth = { kind: 'gain-map', baseBits: 8, mapBits: 8 } as const;
const photo = (gamut: SupplementaryFacts['gamut']): InspectedAsset => ({
  assetId: 'asset_photo',
  deliveryRevision: '1',
  defaultSourceId: 'source_photo',
  sources: [
    {
      sourceId: 'source_photo',
      facts: {
        model: 'gain-map-iso-jpeg',
        mimeType: 'image/jpeg',
        width: 4032,
        height: 3024,
        byteLength: 1000,
        digest: 'a'.repeat(64),
      },
      inspection: { status: 'inspected', facts: { range: 'hdr', gamut, depth, alpha: 'opaque' } },
    },
  ],
});
const rowsOf = (hdrTools: boolean, gamut: SupplementaryFacts['gamut'] = 'p3') =>
  describeCapabilities({ hdrTools })(photo(gamut)).capabilities.map(
    ({ coverage: _, ...row }) => row
  );
const still = { motion: 'static', alpha: 'opaque' } as const;

it.each([false, true])(
  'announces the SDR WebP of a gain-map JPEG beside its original (HDR tools: %s)',
  capabilityTests,
  (hdrTools) => {
    const snapshot = describeCapabilities({ hdrTools })(photo('p3'));
    const rows = snapshot.capabilities.map(({ coverage: _, ...row }) => row);

    expect(snapshot.limits).toHaveLength(1);
    expect(snapshot.limits[0]?.fits).toEqual(['inside', 'cover', 'fill']);
    expect(rows).toHaveLength(2);
    expect(rows).toEqual(
      expect.arrayContaining([
        {
          kind: 'qualified',
          ...still,
          format: 'webp',
          range: 'sdr',
          gamut: 'srgb',
          depth: { kind: 'single', bits: 8 },
        },
        { kind: 'original-only', ...still, format: 'jpg', range: 'hdr', gamut: 'p3', depth },
      ])
    );
  }
);

it('announces only the original of a gain-map JPEG in other primaries', capabilityTests, () => {
  expect(rowsOf(true, 'rec2020')).toEqual([
    { kind: 'original-only', ...still, format: 'jpg', range: 'hdr', gamut: 'rec2020', depth },
  ]);
});
