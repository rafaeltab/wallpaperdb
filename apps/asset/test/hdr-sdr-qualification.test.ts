import { describe, expect, it } from 'vitest';
import {
  type AcceptedSource,
  combinedQualification,
  defaultRenditionQualification,
  hdrAvifQualification,
  hdrToSdrAvifQualification,
  hdrToSdrWebpQualification,
  qualifiedHdrToSdrJob,
  type RenditionProcessingJob,
  type RenditionRequest,
  type SupplementaryFacts,
} from '../src/capabilities/sources/index.js';
import { capabilityTests } from './helpers/tags.js';

type QualifiedRenditionTarget = Parameters<typeof hdrToSdrAvifQualification.qualify>[0]['target'];

const source = (facts: Partial<AcceptedSource['facts']> = {}): AcceptedSource => ({
  sourceId: 'source_hdr',
  layout: 'asset-layout-1',
  facts: {
    model: 'hdr-avif',
    mimeType: 'image/avif',
    width: 3840,
    height: 2160,
    byteLength: 1000,
    digest: 'a'.repeat(64),
    hasAlpha: true,
    orientation: 1,
    ...facts,
  },
});
const pq10: SupplementaryFacts = {
  range: 'hdr',
  gamut: 'rec2020',
  depth: { kind: 'single', bits: 10 },
  alpha: 'fractional',
};
const target = (changes: Partial<QualifiedRenditionTarget> = {}): QualifiedRenditionTarget => ({
  width: 1920,
  height: 1080,
  exactGeometry: false,
  format: 'avif',
  mimeType: 'image/avif',
  motion: 'static',
  range: 'sdr',
  gamut: 'srgb',
  depth: { kind: 'auto' },
  transparency: { kind: 'preserve-alpha', alpha: 'fractional' },
  framing: 'proportional',
  contentWidth: 1920,
  contentHeight: 1080,
  ...changes,
});
const qualify = (
  changes: Partial<QualifiedRenditionTarget> = {},
  supplementary: SupplementaryFacts = pq10,
  from = source()
) => hdrToSdrAvifQualification.qualify({ source: from, supplementary, target: target(changes) });
const exact = (bits: number) =>
  ({
    depth: { kind: 'exact', depth: { kind: 'single', bits } },
  }) as const;
const sdr12 = {
  format: 'avif',
  motion: 'static',
  range: 'sdr',
  gamut: 'srgb',
  depth: { kind: 'single', bits: 12 },
  alpha: 'fractional',
} as const;
const limits = { maxAnimationFrames: 100, maxAnimationPixels: 1_000_000 };

describe('HDR to SDR AVIF qualification', capabilityTests, () => {
  it('maps an HDR AVIF Source to 12-bit sRGB AVIF with its alpha when geometry changes', () => {
    for (const framing of ['proportional', 'cover', 'fill'] as const)
      expect(qualify({ framing })).toEqual({
        path: 'hdr-to-sdr',
        mimeType: 'image/avif',
        ...sdr12,
        gamutOperation: 'convert',
        alphaOperation: { kind: 'keep' },
      });
    expect(qualify(exact(12))?.depth).toEqual({ kind: 'single', bits: 12 });
    expect(qualify({}, { ...pq10, gamut: 'p3', alpha: 'opaque' })?.alpha).toBe('opaque');
  });

  it('maps an HDR AVIF Source to 8-bit sRGB-gamut WebP with its alpha', () => {
    const webp = { format: 'webp', mimeType: 'image/webp' } as const;
    const qualified = (changes: Partial<QualifiedRenditionTarget> = {}) =>
      hdrToSdrWebpQualification.qualify({
        source: source(),
        supplementary: pq10,
        target: target({ ...webp, ...changes }),
      });
    expect(qualified()).toEqual({
      path: 'hdr-to-sdr',
      ...webp,
      motion: 'static',
      range: 'sdr',
      gamut: 'srgb',
      depth: { kind: 'single', bits: 8 },
      alpha: 'fractional',
      gamutOperation: 'convert',
      alphaOperation: { kind: 'keep' },
    });
    expect(qualified(exact(8))?.depth).toEqual({ kind: 'single', bits: 8 });
    expect(qualified(exact(12))).toBeUndefined();
    expect(qualified({ range: 'hdr' })).toBeUndefined();
    expect(qualified({ gamut: 'p3' })).toBeUndefined();
    expect(qualified({ motion: 'animated' })).toBeUndefined();
    expect(qualified({ format: 'avif', mimeType: 'image/avif' })).toBeUndefined();
    expect(qualified({ transparency: { kind: 'background', color: '#000000' } })).toBeUndefined();
  });

  it('declines depths that cannot hold near-black tones within the tone policy', () => {
    expect(qualify(exact(8))).toBeUndefined();
    expect(qualify(exact(10))).toBeUndefined();
    expect(qualify(exact(16))).toBeUndefined();
  });

  it('declines every other output', () => {
    expect(qualify({ range: 'hdr' })).toBeUndefined();
    expect(qualify({ gamut: 'p3' })).toBeUndefined();
    expect(qualify({ format: 'png', mimeType: 'image/png' })).toBeUndefined();
    expect(qualify({ format: 'webp', mimeType: 'image/webp' })).toBeUndefined();
    expect(qualify({ motion: 'animated' })).toBeUndefined();
    expect(qualify({ transparency: { kind: 'background', color: '#000000' } })).toBeUndefined();
    expect(qualify({ framing: 'contain', padding: '#000000' })).toBeUndefined();
  });

  it('maps the Source at its own geometry, where the HDR path would return the Source', () => {
    const whole = { width: 3840, height: 2160, contentWidth: 3840, contentHeight: 2160 };
    expect(qualify({ ...whole, exactGeometry: true })?.path).toBe('hdr-to-sdr');
    expect(may({}, pq10, pq10, 'exact')).toBe(true);
    expect(runs(whole)).toBe(12);
  });

  it('declines Sources outside the qualified model', () => {
    expect(qualify({}, { ...pq10, range: 'sdr' })).toBeUndefined();
    expect(qualify({}, { ...pq10, gamut: 'srgb' })).toBeUndefined();
    expect(
      qualify({}, { ...pq10, depth: { kind: 'gain-map', baseBits: 8, mapBits: 8 } })
    ).toBeUndefined();
    expect(qualify({}, pq10, source({ mimeType: 'image/png' }))).toBeUndefined();
    expect(qualify({}, pq10, source({ width: 4096, height: 4097 }))).toBeUndefined();
    expect(
      qualify({}, pq10, source({ animation: { frames: 2, loop: 0, delaysMs: [100, 100] } }))
    ).toBeUndefined();
  });

  it('declares the SDR output beside the HDR output of the same Source', () => {
    expect(hdrToSdrAvifQualification.outputs(source().facts, pq10, limits)).toEqual([
      { ...sdr12, fits: ['inside', 'cover', 'fill'] },
    ]);
    expect(hdrToSdrAvifQualification.outputs(source().facts, null, limits)).toEqual([]);
    const combined = combinedQualification(
      defaultRenditionQualification,
      hdrAvifQualification,
      hdrToSdrAvifQualification
    );
    expect(combined.outputs(source().facts, pq10, limits).map((output) => output.range)).toEqual([
      'hdr',
      'sdr',
    ]);
    const input = { source: source(), supplementary: pq10 };
    expect(combined.qualify({ ...input, target: target() })?.path).toBe('hdr-to-sdr');
    expect(
      combined.qualify({ ...input, target: target({ range: 'hdr', gamut: 'rec2020' }) })?.path
    ).toBe('hdr-resize');
  });

  const request = (changes: Partial<RenditionRequest> = {}): RenditionRequest => ({
    width: 1920,
    height: 'inherit',
    format: 'inherit',
    motion: 'inherit',
    range: 'sdr',
    gamut: 'srgb',
    depth: 'auto',
    transparency: 'inherit',
    ...changes,
  });
  const may = (
    changes: Partial<RenditionRequest> = {},
    sourceSup: SupplementaryFacts | null = pq10,
    refSup: SupplementaryFacts | null = sourceSup,
    framing: 'proportional' | 'contain' | 'exact' = 'proportional'
  ) =>
    hdrToSdrAvifQualification.mayQualify({
      source: source(),
      reference: source(),
      request: request(changes),
      target: { width: 1920, height: 1080, exact: framing === 'exact', framing },
      sourceSup,
      refSup,
    });

  it('keeps a request possible until inspected facts rule it out', () => {
    expect(may()).toBe(true);
    expect(may({}, null)).toBe(true);
    expect(may({ depth: 12 })).toBe(true);
    expect(may({ range: 'preserve' }, pq10, { ...pq10, range: 'sdr', gamut: 'srgb' })).toBe(true);
    expect(may({ range: 'preserve' }, pq10, null)).toBe(true);
    expect(may({ range: 'preserve' })).toBe(false);
    expect(may({ range: 'inherit' })).toBe(false);
    expect(may({ range: 'hdr' })).toBe(false);
    expect(may({ gamut: 'p3' })).toBe(false);
    expect(may({ gamut: 'inherit' })).toBe(false);
    expect(may({ gamut: 'inherit' }, null)).toBe(true);
    expect(may({ depth: 8 })).toBe(false);
    expect(may({ depth: 10 })).toBe(false);
    expect(may({ format: 'jpg' })).toBe(false);
    expect(may({ motion: 'animated' })).toBe(false);
    expect(may({ transparency: '#000000' })).toBe(false);
    expect(may({}, { ...pq10, range: 'sdr' })).toBe(false);
    expect(may({}, pq10, pq10, 'contain')).toBe(false);
  });

  it('offers 8-bit WebP to a request that names WebP without a depth', () => {
    const webp = (changes: Partial<RenditionRequest> = {}) =>
      hdrToSdrWebpQualification.mayQualify({
        source: source(),
        reference: source(),
        request: request({ format: 'webp', ...changes }),
        target: { width: 1920, height: 1080, exact: false, framing: 'proportional' },
        sourceSup: pq10,
        refSup: pq10,
      });
    expect(webp()).toBe(true);
    expect(webp({ depth: 8 })).toBe(true);
    expect(webp({ depth: 12 })).toBe(false);
    expect(webp({ format: 'inherit' })).toBe(false);
    expect(webp({ gamut: 'p3' })).toBe(false);
    expect(webp({ range: 'hdr' })).toBe(false);
    // The AVIF path leaves a WebP request to this one.
    expect(may({ format: 'webp' })).toBe(false);
  });

  const job = (changes: Partial<RenditionProcessingJob> = {}): RenditionProcessingJob => ({
    assetId: 'asset_hdr',
    sourceId: 'source_hdr',
    sourceFacts: source().facts,
    path: 'hdr-to-sdr',
    format: 'avif',
    mimeType: 'image/avif',
    width: 1920,
    height: 1080,
    framing: 'proportional',
    contentWidth: 1920,
    contentHeight: 1080,
    motion: 'static',
    range: 'sdr',
    gamut: 'srgb',
    depth: { kind: 'single', bits: 12 },
    alpha: 'fractional',
    gamutOperation: 'convert',
    alphaOperation: { kind: 'keep' },
    maxOutputBytes: 1000,
    readExpiresAt: 0,
    ...changes,
  });
  const runs = (changes: Partial<RenditionProcessingJob> = {}) =>
    qualifiedHdrToSdrJob(job(changes))?.bits;

  it('runs only jobs of the qualified path', () => {
    expect(runs()).toBe(12);
    expect(runs({ path: 'hdr-resize' })).toBeUndefined();
    expect(runs({ range: 'hdr' })).toBeUndefined();
    expect(runs({ gamut: 'p3' })).toBeUndefined();
    expect(runs({ gamutOperation: 'keep' })).toBeUndefined();
    expect(runs({ depth: { kind: 'single', bits: 8 } })).toBeUndefined();
    expect(runs({ format: 'webp' })).toBeUndefined();
    expect(runs({ format: 'webp', depth: { kind: 'single', bits: 12 } })).toBeUndefined();
    expect(
      qualifiedHdrToSdrJob(job({ format: 'webp', depth: { kind: 'single', bits: 8 } }))
    ).toEqual({ format: 'webp', bits: 8 });
    expect(runs({ motion: 'animated' })).toBeUndefined();
    expect(runs({ alphaOperation: { kind: 'drop' } })).toBeUndefined();
    expect(runs({ storedProfile: 'sdr-hq-2' })).toBeUndefined();
    expect(runs({ width: 7680, contentWidth: 7680 })).toBeUndefined();
    expect(runs({ framing: 'contain', padding: '#000000' })).toBeUndefined();
  });
});
