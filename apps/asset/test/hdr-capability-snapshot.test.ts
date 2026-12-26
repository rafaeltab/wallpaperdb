import { expect, it } from 'vitest';
import { parseAuthority } from '../src/authority.js';
import {
  describeCapabilities,
  type InspectedAsset,
  type SupplementaryFacts,
} from '../src/capabilities/inspection/index.js';
import { authorityFixture } from './fixtures/authority.js';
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
const animatedAsset = (frames: number, size: number): InspectedAsset => ({
  assetId: 'asset_anim_hdr',
  deliveryRevision: '1',
  defaultSourceId: 'source_anim_hdr',
  sources: [
    {
      sourceId: 'source_anim_hdr',
      facts: {
        model: 'animated-hdr-pq-avif',
        mimeType: 'image/avif',
        width: size,
        height: size,
        animation: { frames, loop: 0, delaysMs: Array.from({ length: frames }, () => 40) },
        byteLength: 1000,
        digest: 'd'.repeat(64),
      },
      inspection: { status: 'inspected', facts: pq10 },
    },
  ],
});
const rowsOf = (hdrTools: boolean, asset = hdrAsset()) =>
  describeCapabilities({ hdrTools })(asset).capabilities.map(({ coverage: _, ...row }) => row);
const avif = { format: 'avif', motion: 'static', alpha: 'opaque' } as const;

it(
  'announces the same-transfer output and the sRGB AVIF, WebP, JPEG and PNG of an HDR Source',
  capabilityTests,
  () => {
    const snapshot = describeCapabilities({ hdrTools: true })(hdrAsset());
    const rows = snapshot.capabilities.map(({ coverage: _, ...row }) => row);
    expect(rows).toHaveLength(5);
    expect(snapshot.limits).toHaveLength(1);
    expect(snapshot.limits[0]?.fits).toEqual(['inside', 'cover', 'fill']);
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
        {
          kind: 'qualified',
          ...avif,
          format: 'jpg',
          range: 'sdr',
          gamut: 'srgb',
          depth: { kind: 'single', bits: 8 },
        },
        {
          kind: 'qualified',
          ...avif,
          format: 'png',
          range: 'sdr',
          gamut: 'srgb',
          depth: { kind: 'single', bits: 16 },
        },
      ])
    );
  }
);

it(
  'assigns distinct fit limits to SDR and HDR rows and unions fits for shared native sizes',
  capabilityTests,
  () => {
    const mixed: InspectedAsset = {
      assetId: 'asset_mixed',
      deliveryRevision: '1',
      defaultSourceId: 'source_hdr',
      sources: [
        {
          sourceId: 'source_sdr',
          facts: {
            model: 'sdr-png',
            mimeType: 'image/png',
            width: 1920,
            height: 1080,
            byteLength: 1000,
            digest: 'b'.repeat(64),
          },
          inspection: {
            status: 'inspected',
            facts: {
              range: 'sdr',
              gamut: 'srgb',
              depth: { kind: 'single', bits: 8 },
              alpha: 'opaque',
            },
          },
        },
        {
          sourceId: 'source_hdr_same',
          facts: {
            model: 'hdr-pq-avif',
            mimeType: 'image/avif',
            width: 1920,
            height: 1080,
            byteLength: 1000,
            digest: 'c'.repeat(64),
          },
          inspection: { status: 'inspected', facts: pq10 },
        },
        {
          sourceId: 'source_hdr_4k',
          facts: {
            model: 'hdr-pq-avif',
            mimeType: 'image/avif',
            width: 3840,
            height: 2160,
            byteLength: 1000,
            digest: 'a'.repeat(64),
          },
          inspection: { status: 'inspected', facts: pq10 },
        },
      ],
    };
    const snapshot = describeCapabilities({ hdrTools: true })(mixed);
    expect(snapshot.limits.map((entry) => entry.fits)).toEqual([
      ['inside', 'contain', 'cover', 'fill'],
      ['inside', 'cover', 'fill'],
    ]);
    const webpSdr = snapshot.capabilities.find(
      (row) =>
        row.kind === 'qualified' &&
        row.format === 'webp' &&
        row.range === 'sdr' &&
        row.gamut === 'srgb'
    );
    expect(webpSdr?.coverage).toEqual([
      { nativeIndex: 0, limitsIndex: 0 },
      { nativeIndex: 1, limitsIndex: 1 },
    ]);
    const avifHdr = snapshot.capabilities.find(
      (row) => row.kind === 'qualified' && row.format === 'avif' && row.range === 'hdr'
    );
    expect(avifHdr?.coverage).toEqual([
      { nativeIndex: 0, limitsIndex: 1 },
      { nativeIndex: 1, limitsIndex: 1 },
    ]);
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

it(
  'announces animated HDR outputs up to 95 frames / 25 MP and static-only above either bound',
  capabilityTests,
  () => {
    const describe = describeCapabilities({ hdrTools: true });
    const atLimit = describe(animatedAsset(95, 512));
    expect(atLimit.limits).toMatchObject([
      {
        fits: ['inside', 'cover', 'fill'],
        maxAnimationFrames: 10000,
        maxAnimationPixels: 50000000,
      },
      { fits: ['inside', 'cover', 'fill'], maxAnimationFrames: 95, maxAnimationPixels: 25000000 },
    ]);
    const animatedRow = atLimit.capabilities.find(
      (row) => row.kind === 'qualified' && row.motion === 'animated'
    );
    expect(animatedRow?.coverage).toEqual([{ nativeIndex: 0, limitsIndex: 1 }]);

    for (const over of [animatedAsset(96, 512), animatedAsset(96, 128), animatedAsset(90, 540)]) {
      const snapshot = describe(over);
      expect(
        snapshot.capabilities.some((row) => row.kind === 'qualified' && row.motion === 'animated')
      ).toBe(false);
      expect(
        snapshot.capabilities.some(
          (row) => row.kind === 'original-only' && row.motion === 'animated'
        )
      ).toBe(true);
    }
  }
);

it(
  'announces longer animated HDR for a larger configured staged-byte budget',
  capabilityTests,
  () => {
    const { renditionProcessing } = parseAuthority({
      ...authorityFixture(),
      sourceOperations: { maxStagedBytes: 536870912 },
    });
    const describe = describeCapabilities({ limits: renditionProcessing, hdrTools: true });
    const announced = describe(animatedAsset(190, 512));
    expect(announced.limits).toContainEqual(
      expect.objectContaining({
        fits: ['inside', 'cover', 'fill'],
        maxAnimationFrames: 190,
        maxAnimationPixels: 50000000,
      })
    );
    const motions = (frames: number) =>
      describe(animatedAsset(frames, 512)).capabilities.flatMap((row) =>
        row.kind === 'qualified' ? [row.motion] : []
      );
    expect(motions(190)).toContain('animated');
    expect(motions(191)).not.toContain('animated');
  }
);
