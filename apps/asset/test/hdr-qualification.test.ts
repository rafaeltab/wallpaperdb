import { describe, expect, it } from 'vitest';
import {
  combinedQualification,
  defaultRenditionQualification,
  hdrAvifQualification,
  qualifiedHdrJobDepthBits,
  type AcceptedSource,
  type RenditionProcessingJob,
  type RenditionRequest,
  type SupplementaryFacts,
} from '../src/capabilities/sources/index.js';
import { capabilityTests } from './helpers/tags.js';

type QualifiedRenditionTarget = Parameters<typeof hdrAvifQualification.qualify>[0]['target'];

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
  range: 'hdr',
  gamut: 'rec2020',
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
) => hdrAvifQualification.qualify({ source: from, supplementary, target: target(changes) });

describe('same-transfer HDR AVIF qualification', capabilityTests, () => {
  it('keeps range, gamut, coded depth and alpha when geometry changes', () => {
    for (const framing of ['proportional', 'cover', 'fill'] as const)
      expect(qualify({ framing })).toEqual({
        path: 'hdr-resize',
        format: 'avif',
        mimeType: 'image/avif',
        motion: 'static',
        range: 'hdr',
        gamut: 'rec2020',
        depth: { kind: 'single', bits: 10 },
        alpha: 'fractional',
        gamutOperation: 'keep',
        alphaOperation: { kind: 'keep' },
      });
    expect(
      qualify({ depth: { kind: 'exact', depth: { kind: 'single', bits: 10 } } })
    ).toBeDefined();
    expect(qualify({ transparency: { kind: 'coerce' } })?.alpha).toBe('fractional');
  });

  it('declines every output that would change the HDR encoding', () => {
    expect(qualify({ range: 'sdr' })).toBeUndefined();
    expect(qualify({ gamut: 'p3' })).toBeUndefined();
    expect(qualify({ gamut: 'srgb' })).toBeUndefined();
    expect(qualify({ format: 'png', mimeType: 'image/png' })).toBeUndefined();
    expect(qualify({ motion: 'animated' })).toBeUndefined();
    expect(
      qualify({ depth: { kind: 'exact', depth: { kind: 'single', bits: 8 } } })
    ).toBeUndefined();
    expect(qualify({ transparency: { kind: 'background', color: '#000000' } })).toBeUndefined();
  });

  it('declines geometry it does not draw and exact geometry, which is the Source itself', () => {
    expect(qualify({ framing: 'contain', padding: '#000000' })).toBeUndefined();
    expect(qualify({ exactGeometry: true })).toBeUndefined();
  });

  it('declines Sources outside the qualified model', () => {
    expect(qualify({}, { ...pq10, range: 'sdr' })).toBeUndefined();
    expect(qualify({}, { ...pq10, range: null })).toBeUndefined();
    expect(qualify({ gamut: 'srgb' }, { ...pq10, gamut: 'srgb' })).toBeUndefined();
    expect(qualify({}, { ...pq10, depth: { kind: 'single', bits: 16 } })).toBeUndefined();
    expect(
      qualify({}, { ...pq10, depth: { kind: 'gain-map', baseBits: 8, mapBits: 8 } })
    ).toBeUndefined();
    expect(qualify({}, { ...pq10, alpha: null })).toBeUndefined();
    expect(qualify({}, pq10, source({ mimeType: 'image/png' }))).toBeUndefined();
    expect(qualify({}, pq10, source({ width: 4096, height: 4097 }))).toBeUndefined();
    expect(qualify({}, pq10, source({ width: 4096, height: 4096 }))?.path).toBe('hdr-resize');
    expect(qualify({}, pq10, source({ orientation: 6 }))?.path).toBe('hdr-resize');
    expect(
      qualify({}, pq10, source({ animation: { frames: 2, loop: 0, delaysMs: [100, 100] } }))
    ).toBeUndefined();
  });

  it('declares one HDR output with the Source characteristics', () => {
    const limits = { maxAnimationFrames: 100, maxAnimationPixels: 1_000_000 };
    expect(hdrAvifQualification.outputs(source().facts, pq10, limits)).toEqual([
      {
        format: 'avif',
        motion: 'static',
        range: 'hdr',
        gamut: 'rec2020',
        depth: { kind: 'single', bits: 10 },
        alpha: 'fractional',
        fits: ['inside', 'cover', 'fill'],
      },
    ]);
    expect(hdrAvifQualification.outputs(source().facts, null, limits)).toEqual([]);
  });

  const request = (changes: Partial<RenditionRequest> = {}): RenditionRequest => ({
    width: 1920,
    height: 'inherit',
    format: 'inherit',
    motion: 'inherit',
    range: 'inherit',
    gamut: 'inherit',
    depth: 'auto',
    transparency: 'inherit',
    ...changes,
  });
  const may = (
    changes: Partial<RenditionRequest> = {},
    sourceSup: SupplementaryFacts | null = pq10,
    framing: 'proportional' | 'contain' | 'exact' = 'proportional'
  ) =>
    hdrAvifQualification.mayQualify({
      source: source(),
      reference: source(),
      request: request(changes),
      target: { width: 1920, height: 1080, exact: framing === 'exact', framing },
      sourceSup,
      refSup: sourceSup,
    });

  it('keeps a request possible until inspected facts rule it out', () => {
    expect(may()).toBe(true);
    expect(may({}, null)).toBe(true);
    expect(may({ range: 'hdr', gamut: 'rec2020', depth: 10 })).toBe(true);
    expect(may({ range: 'sdr' })).toBe(false);
    expect(may({ gamut: 'p3' })).toBe(false);
    expect(may({ gamut: 'srgb' }, null)).toBe(false);
    expect(may({ depth: 8 })).toBe(false);
    expect(may({ format: 'jpg' })).toBe(false);
    expect(may({ motion: 'animated' })).toBe(false);
    expect(may({ transparency: '#000000' })).toBe(false);
    expect(may({}, { ...pq10, range: 'sdr' })).toBe(false);
    expect(may({}, pq10, 'contain')).toBe(false);
    expect(may({}, pq10, 'exact')).toBe(false);
  });

  it('combines paths in order and declares the outputs of each', () => {
    const combined = combinedQualification(defaultRenditionQualification, hdrAvifQualification);
    expect(
      combined.qualify({ source: source(), supplementary: pq10, target: target() })?.path
    ).toBe('hdr-resize');
    const limits = { maxAnimationFrames: 100, maxAnimationPixels: 1_000_000 };
    expect(combined.outputs(source().facts, pq10, limits)).toHaveLength(1);
  });

  const job = (changes: Partial<RenditionProcessingJob> = {}): RenditionProcessingJob => ({
    assetId: 'asset_hdr',
    sourceId: 'source_hdr',
    sourceFacts: source().facts,
    path: 'hdr-resize',
    format: 'avif',
    mimeType: 'image/avif',
    width: 1920,
    height: 1080,
    framing: 'proportional',
    contentWidth: 1920,
    contentHeight: 1080,
    motion: 'static',
    range: 'hdr',
    gamut: 'rec2020',
    depth: { kind: 'single', bits: 10 },
    alpha: 'fractional',
    gamutOperation: 'keep',
    alphaOperation: { kind: 'keep' },
    maxOutputBytes: 1000,
    readExpiresAt: 0,
    ...changes,
  });

  it('runs only jobs of the qualified path', () => {
    expect(qualifiedHdrJobDepthBits(job())).toBe(10);
    expect(qualifiedHdrJobDepthBits(job({ path: 'sdr-resize' }))).toBeUndefined();
    expect(qualifiedHdrJobDepthBits(job({ width: 7680, contentWidth: 7680 }))).toBeUndefined();
    expect(
      qualifiedHdrJobDepthBits(job({ framing: 'contain', padding: '#000000' }))
    ).toBeUndefined();
    expect(qualifiedHdrJobDepthBits(job({ contentWidth: 1000 }))).toBeUndefined();
    expect(qualifiedHdrJobDepthBits(job({ storedProfile: 'sdr-hq-2' }))).toBeUndefined();
    expect(qualifiedHdrJobDepthBits(job({ gamutOperation: 'convert' }))).toBeUndefined();
    expect(qualifiedHdrJobDepthBits(job({ alphaOperation: { kind: 'drop' } }))).toBeUndefined();
    expect(qualifiedHdrJobDepthBits(job({ depth: { kind: 'single', bits: 16 } }))).toBeUndefined();
    expect(qualifiedHdrJobDepthBits(job({ range: 'sdr' }))).toBeUndefined();
    expect(qualifiedHdrJobDepthBits(job({ gamut: 'srgb' }))).toBeUndefined();
  });
});
