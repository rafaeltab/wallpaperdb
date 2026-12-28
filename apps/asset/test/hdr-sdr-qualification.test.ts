import { describe, expect, it } from 'vitest';
import {
  processingSupport,
  type AcceptedSource,
  type QualifiedRenditionPath,
  type RenditionProcessingJob,
  type RenditionRequest,
  type SupplementaryFacts,
} from '../src/capabilities/sources/index.js';
import { capabilityTests } from './helpers/tags.js';

const support = processingSupport(true);
const withoutHdr = processingSupport(false);
type QualifiedRenditionTarget = Parameters<typeof support.qualify>[0]['target'];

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
const opaque: SupplementaryFacts = { ...pq10, alpha: 'opaque' };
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
) => support.qualify({ source: from, supplementary, target: target(changes) });
const exact = (bits: number) =>
  ({
    depth: { kind: 'exact', depth: { kind: 'single', bits } },
  }) as const;
const mimeTypes = {
  avif: 'image/avif',
  webp: 'image/webp',
  jpg: 'image/jpeg',
  png: 'image/png',
  gif: 'image/gif',
} as const;
const limits = { maxAnimationFrames: 100, maxAnimationPixels: 1_000_000 };

const jobFrom = (
  qualified: QualifiedRenditionPath,
  from = source(),
  changes: Partial<RenditionProcessingJob> = {}
): RenditionProcessingJob => ({
  assetId: 'asset_hdr',
  sourceId: from.sourceId,
  sourceFacts: from.facts,
  path: qualified.path,
  format: qualified.format,
  mimeType: qualified.mimeType,
  width: 1920,
  height: 1080,
  framing: 'proportional',
  contentWidth: 1920,
  contentHeight: 1080,
  motion: qualified.motion,
  range: qualified.range,
  gamut: qualified.gamut,
  depth: qualified.depth,
  alpha: qualified.alpha,
  gamutOperation: qualified.gamutOperation,
  alphaOperation: qualified.alphaOperation,
  maxOutputBytes: 1000,
  readExpiresAt: 0,
  ...changes,
});

describe('HDR to SDR qualification', capabilityTests, () => {
  it('maps an HDR AVIF Source to 12-bit sRGB AVIF with its alpha when geometry changes', () => {
    for (const framing of ['proportional', 'cover', 'fill'] as const)
      expect(qualify({ framing })).toEqual({
        path: 'hdr-to-sdr',
        format: 'avif',
        mimeType: 'image/avif',
        motion: 'static',
        range: 'sdr',
        gamut: 'srgb',
        depth: { kind: 'single', bits: 12 },
        alpha: 'fractional',
        gamutOperation: 'convert',
        alphaOperation: { kind: 'keep' },
      });
    expect(qualify(exact(12))?.depth).toEqual({ kind: 'single', bits: 12 });
    expect(qualify({}, { ...pq10, gamut: 'p3', alpha: 'opaque' })?.alpha).toBe('opaque');
    expect(qualify(exact(8))).toBeUndefined();
    expect(qualify(exact(10))).toBeUndefined();
    expect(qualify(exact(16))).toBeUndefined();
  });

  it('maps an HDR AVIF Source to 8-bit sRGB WebP, 8-bit opaque JPEG, and 16-bit PNG', () => {
    expect(qualify({ format: 'webp', mimeType: 'image/webp' })).toEqual({
      path: 'hdr-to-sdr',
      format: 'webp',
      mimeType: 'image/webp',
      motion: 'static',
      range: 'sdr',
      gamut: 'srgb',
      depth: { kind: 'single', bits: 8 },
      alpha: 'fractional',
      gamutOperation: 'convert',
      alphaOperation: { kind: 'keep' },
    });
    expect(qualify({ format: 'webp', mimeType: 'image/webp', ...exact(12) })).toBeUndefined();
    expect(qualify({ format: 'webp', mimeType: 'image/webp', range: 'hdr' })).toBeUndefined();
    expect(qualify({ format: 'webp', mimeType: 'image/webp', gamut: 'p3' })).toBeUndefined();
    expect(qualify({ format: 'webp', mimeType: 'image/webp', motion: 'animated' })).toBeUndefined();
    expect(
      qualify({
        format: 'webp',
        mimeType: 'image/webp',
        transparency: { kind: 'background', color: '#000000' },
      })
    ).toBeUndefined();

    expect(qualify({ format: 'jpg', mimeType: 'image/jpeg' }, opaque)).toEqual({
      path: 'hdr-to-sdr',
      format: 'jpg',
      mimeType: 'image/jpeg',
      motion: 'static',
      range: 'sdr',
      gamut: 'srgb',
      depth: { kind: 'single', bits: 8 },
      alpha: 'opaque',
      gamutOperation: 'convert',
      alphaOperation: { kind: 'keep' },
    });
    expect(qualify({ format: 'jpg', mimeType: 'image/jpeg' }, pq10)).toBeUndefined();
    expect(
      qualify({ format: 'jpg', mimeType: 'image/jpeg' }, { ...pq10, alpha: 'binary' })
    ).toBeUndefined();
    expect(
      qualify({ format: 'jpg', mimeType: 'image/jpeg', ...exact(16) }, opaque)
    ).toBeUndefined();
    expect(
      qualify(
        {
          format: 'jpg',
          mimeType: 'image/jpeg',
          transparency: { kind: 'background', color: '#000000' },
        },
        opaque
      )
    ).toBeUndefined();
    expect(
      qualify({ format: 'jpg', mimeType: 'image/jpeg', range: 'hdr' }, opaque)
    ).toBeUndefined();
    expect(qualify({ format: 'jpg', mimeType: 'image/jpeg', gamut: 'p3' }, opaque)).toBeUndefined();
    expect(
      qualify({ format: 'jpg', mimeType: 'image/jpeg', motion: 'animated' }, opaque)
    ).toBeUndefined();

    expect(qualify({ format: 'png', mimeType: 'image/png' }, pq10)).toEqual({
      path: 'hdr-to-sdr',
      format: 'png',
      mimeType: 'image/png',
      motion: 'static',
      range: 'sdr',
      gamut: 'srgb',
      depth: { kind: 'single', bits: 16 },
      alpha: 'fractional',
      gamutOperation: 'convert',
      alphaOperation: { kind: 'keep' },
    });
    expect(qualify({ format: 'png', mimeType: 'image/png' }, opaque)?.alpha).toBe('opaque');
    expect(qualify({ format: 'png', mimeType: 'image/png', ...exact(8) })).toBeUndefined();
    expect(qualify({ format: 'png', mimeType: 'image/png', range: 'hdr' })).toBeUndefined();
    expect(qualify({ format: 'png', mimeType: 'image/png', motion: 'animated' })).toBeUndefined();
    expect(qualify({ format: 'png', mimeType: 'image/png', gamut: 'p3' })).toBeUndefined();
    expect(
      qualify({
        format: 'png',
        mimeType: 'image/png',
        transparency: { kind: 'background', color: '#000000' },
      })
    ).toBeUndefined();
  });

  it('declines unsupported outputs and Sources outside the qualified model', () => {
    expect(qualify({ gamut: 'p3' })).toBeUndefined();
    expect(qualify({ format: 'gif', mimeType: 'image/gif' })).toBeUndefined();
    expect(qualify({ motion: 'animated' })).toBeUndefined();
    expect(qualify({ transparency: { kind: 'background', color: '#000000' } })).toBeUndefined();
    expect(qualify({ framing: 'contain', padding: '#000000' })).toBeUndefined();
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

  it('maps the Source at its own geometry, where the HDR path would return the Source', () => {
    const whole = { width: 3840, height: 2160, contentWidth: 3840, contentHeight: 2160 };
    const qualified = qualify({ ...whole, exactGeometry: true });
    expect(qualified?.path).toBe('hdr-to-sdr');
    expect(may({}, pq10, pq10, 'exact')).toBe(true);
    expect(support.classifyJob(jobFrom(qualified!, source(), whole))).toEqual({
      kind: 'hdr-avif',
      output: { format: 'avif', bits: 12, toSdr: true },
    });
  });

  it('gives JPEG and PNG the first frame of an animated Source and never its motion', () => {
    const animated = source({
      model: 'animated-hdr-pq-avif',
      hasAlpha: false,
      animation: { frames: 2, loop: 0, delaysMs: [100, 100] },
    });
    for (const format of ['jpg', 'png'] as const) {
      const targetFormat = { format, mimeType: mimeTypes[format] };
      expect(qualify(targetFormat, opaque, animated)?.motion).toBe('static');
      expect(qualify({ ...targetFormat, motion: 'animated' }, opaque, animated)).toBeUndefined();
      expect(
        support
          .outputs(animated.facts, opaque, limits)
          .filter((output) => output.format === format)
          .map((output) => output.motion)
      ).toEqual(['static']);
    }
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
    support.mayQualify({
      source: source(),
      reference: source(),
      request: request(changes),
      target: { width: 1920, height: 1080, exact: framing === 'exact', framing },
      sourceSup,
      refSup,
    });

  it('keeps HDR-to-SDR requests possible until inspected facts rule them out', () => {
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
    expect(may({ motion: 'animated' })).toBe(false);
    expect(may({ transparency: '#000000' })).toBe(false);
    expect(may({}, { ...pq10, range: 'sdr' })).toBe(false);
    expect(may({}, pq10, pq10, 'contain')).toBe(false);

    // WebP negatives
    expect(may({ format: 'webp' })).toBe(true);
    expect(may({ format: 'webp', depth: 8 })).toBe(true);
    expect(may({ format: 'webp', depth: 12 })).toBe(false);
    expect(may({ format: 'webp', gamut: 'p3' })).toBe(false);
    expect(may({ format: 'webp', range: 'hdr' })).toBe(false);
    expect(may({ format: 'webp', motion: 'animated' })).toBe(false);

    // JPEG negatives (opaque only, 8-bit only, static only)
    expect(may({ format: 'jpg', depth: 8 }, opaque)).toBe(true);
    expect(may({ format: 'jpg' }, null)).toBe(true);
    expect(may({ format: 'jpg' }, pq10)).toBe(false);
    expect(may({ format: 'jpg', depth: 16 }, opaque)).toBe(false);
    expect(may({ format: 'jpg', motion: 'animated' }, opaque)).toBe(false);
    expect(may({ format: 'jpg', range: 'hdr' }, opaque)).toBe(false);
    expect(may({ format: 'jpg', gamut: 'p3' }, opaque)).toBe(false);

    // PNG negatives (16-bit only, static only)
    expect(may({ format: 'png', depth: 16 }, pq10)).toBe(true);
    expect(may({ format: 'png', depth: 16 }, opaque)).toBe(true);
    expect(may({ format: 'png', depth: 8 }, pq10)).toBe(false);
    expect(may({ format: 'png', motion: 'animated' }, pq10)).toBe(false);
    expect(may({ format: 'png', gamut: 'p3' }, pq10)).toBe(false);
    expect(may({ format: 'png', range: 'hdr' }, pq10)).toBe(false);
  });

  it('declares literal HDR-to-SDR outputs and agrees across qualify, mayQualify, and classifyJob', () => {
    const fits = ['inside', 'cover', 'fill'];
    const sdrBase = { motion: 'static', range: 'sdr', gamut: 'srgb', fits } as const;
    expect(
      support.outputs(source().facts, pq10, limits).filter((output) => output.range === 'sdr')
    ).toEqual([
      { ...sdrBase, format: 'avif', depth: { kind: 'single', bits: 12 }, alpha: 'fractional' },
      { ...sdrBase, format: 'webp', depth: { kind: 'single', bits: 8 }, alpha: 'fractional' },
      { ...sdrBase, format: 'png', depth: { kind: 'single', bits: 16 }, alpha: 'fractional' },
    ]);
    expect(
      support.outputs(source().facts, opaque, limits).filter((output) => output.range === 'sdr')
    ).toEqual([
      { ...sdrBase, format: 'avif', depth: { kind: 'single', bits: 12 }, alpha: 'opaque' },
      { ...sdrBase, format: 'webp', depth: { kind: 'single', bits: 8 }, alpha: 'opaque' },
      { ...sdrBase, format: 'jpg', depth: { kind: 'single', bits: 8 }, alpha: 'opaque' },
      { ...sdrBase, format: 'png', depth: { kind: 'single', bits: 16 }, alpha: 'opaque' },
    ]);
    expect(withoutHdr.outputs(source().facts, opaque, limits)).toEqual([]);
    expect(support.outputs(source().facts, null, limits)).toEqual([]);

    for (const [label, sup] of [
      ['opaque', opaque],
      ['fractional', pq10],
    ] as const) {
      const outputs = support.outputs(source().facts, sup, limits);
      expect(outputs.length, label).toBeGreaterThan(0);
      for (const output of outputs) {
        const qualified = qualify(
          {
            format: output.format,
            mimeType: mimeTypes[output.format],
            motion: output.motion,
            range: output.range,
            gamut: output.gamut,
            depth: { kind: 'exact', depth: output.depth },
            transparency: { kind: 'preserve-alpha', alpha: output.alpha },
          },
          sup
        );
        expect(qualified, `${label}:${output.format}:${output.range}`).toBeDefined();
        expect(
          may(
            {
              format: output.format,
              motion: output.motion,
              range: output.range,
              gamut: output.gamut,
              depth:
                output.depth.kind === 'single' ? (output.depth.bits as 8 | 10 | 12 | 16) : 'auto',
            },
            sup
          )
        ).toBe(true);
        const job = jobFrom(qualified!);
        const classified = support.classifyJob(job);
        expect(classified).toEqual({
          kind: 'hdr-avif',
          output:
            output.format === 'avif'
              ? {
                  format: 'avif',
                  bits: output.depth.kind === 'single' ? output.depth.bits : 12,
                  toSdr: output.range === 'sdr',
                }
              : {
                  format: output.format,
                  bits: output.depth.kind === 'single' ? output.depth.bits : 8,
                  mimeType: mimeTypes[output.format],
                },
        });
        expect(withoutHdr.classifyJob(job)).toBeUndefined();
      }
    }
  });

  it('rejects non-qualified HDR-to-SDR job mutations during dispatch', () => {
    const baseAvif = qualify()!;
    expect(
      support.classifyJob(jobFrom(baseAvif, source(), { path: 'hdr-resize' }))
    ).toBeUndefined();
    expect(support.classifyJob(jobFrom(baseAvif, source(), { range: 'hdr' }))).toBeUndefined();
    expect(support.classifyJob(jobFrom(baseAvif, source(), { gamut: 'p3' }))).toBeUndefined();
    expect(
      support.classifyJob(jobFrom(baseAvif, source(), { gamutOperation: 'keep' }))
    ).toBeUndefined();
    expect(
      support.classifyJob(jobFrom(baseAvif, source(), { depth: { kind: 'single', bits: 8 } }))
    ).toBeUndefined();
    expect(
      support.classifyJob(jobFrom(baseAvif, source(), { motion: 'animated' }))
    ).toBeUndefined();
    expect(
      support.classifyJob(jobFrom(baseAvif, source(), { alphaOperation: { kind: 'drop' } }))
    ).toBeUndefined();
    expect(
      support.classifyJob(jobFrom(baseAvif, source(), { storedProfile: 'sdr-hq-2' }))
    ).toBeUndefined();
    expect(
      support.classifyJob(jobFrom(baseAvif, source(), { width: 7680, contentWidth: 7680 }))
    ).toBeUndefined();
    expect(
      support.classifyJob(jobFrom(baseAvif, source(), { framing: 'contain', padding: '#000000' }))
    ).toBeUndefined();

    // Per-format WebP, JPEG, and PNG job rejections
    expect(
      support.classifyJob(
        jobFrom(baseAvif, source(), { format: 'webp', depth: { kind: 'single', bits: 12 } })
      )
    ).toBeUndefined();
    const baseJpg = qualify({ format: 'jpg', mimeType: 'image/jpeg' }, opaque)!;
    expect(
      support.classifyJob(jobFrom(baseJpg, source(), { alpha: 'fractional' }))
    ).toBeUndefined();
    expect(
      support.classifyJob(jobFrom(baseJpg, source(), { depth: { kind: 'single', bits: 16 } }))
    ).toBeUndefined();
    expect(support.classifyJob(jobFrom(baseJpg, source(), { motion: 'animated' }))).toBeUndefined();

    const basePng = qualify({ format: 'png', mimeType: 'image/png' }, pq10)!;
    expect(
      support.classifyJob(jobFrom(basePng, source(), { depth: { kind: 'single', bits: 8 } }))
    ).toBeUndefined();
    expect(support.classifyJob(jobFrom(basePng, source(), { motion: 'animated' }))).toBeUndefined();
    expect(
      support.classifyJob(jobFrom(basePng, source(), { gamutOperation: 'keep' }))
    ).toBeUndefined();
  });
});
