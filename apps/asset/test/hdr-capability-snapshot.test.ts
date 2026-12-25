import { expect, it } from 'vitest';
import {
  describeCapabilities,
  type InspectedAsset,
  type SupplementaryFacts,
} from '../src/capabilities/inspection/index.js';
import { capabilityTests } from './helpers/tags.js';

const pq10: SupplementaryFacts = {
  range: 'hdr',
  gamut: 'rec2020',
  depth: { kind: 'single', bits: 10 },
  alpha: 'opaque',
};
const hdrAsset = (facts: SupplementaryFacts = pq10): InspectedAsset => ({
  assetId: 'asset_hdr',
  deliveryRevision: '1',
  defaultSourceId: 'source_hdr',
  sources: [
    {
      sourceId: 'source_hdr',
      facts: {
        model: 'hdr-pq-avif',
        mimeType: 'image/avif',
        width: 3840,
        height: 2160,
        byteLength: 1000,
        digest: 'a'.repeat(64),
      },
      inspection: { status: 'inspected', facts },
    },
  ],
});
const rowsOf = (hdrTools: boolean, asset = hdrAsset()) =>
  describeCapabilities({ hdrTools })(asset).capabilities.map(({ coverage: _, ...row }) => row);
const avif = { format: 'avif', motion: 'static', alpha: 'opaque' } as const;

it(
  'announces the same-transfer output, 12-bit sRGB AVIF and 8-bit sRGB WebP of an HDR Source',
  capabilityTests,
  () => {
    const rows = rowsOf(true);
    expect(rows).toHaveLength(3);
    expect(rows).toEqual(
      expect.arrayContaining([
        { kind: 'qualified', ...avif, range: 'hdr', gamut: 'rec2020', depth: pq10.depth },
        {
          kind: 'qualified',
          ...avif,
          range: 'sdr',
          gamut: 'srgb',
          depth: { kind: 'single', bits: 12 },
        },
        {
          kind: 'qualified',
          ...avif,
          format: 'webp',
          range: 'sdr',
          gamut: 'srgb',
          depth: { kind: 'single', bits: 8 },
        },
      ])
    );
  }
);

it(
  'announces only the original of an HDR Source without the native HDR tools',
  capabilityTests,
  () => {
    expect(rowsOf(false)).toEqual([
      { kind: 'original-only', ...avif, range: 'hdr', gamut: 'rec2020', depth: pq10.depth },
    ]);
  }
);

it('announces no SDR output for an AVIF Source outside the HDR class', capabilityTests, () => {
  const sdr = rowsOf(true, hdrAsset({ ...pq10, range: 'sdr', gamut: 'srgb' }));
  expect(sdr.filter((row) => row.kind === 'qualified')).toEqual([]);
});
