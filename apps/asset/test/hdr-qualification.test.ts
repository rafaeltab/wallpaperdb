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
) => support.qualify({ source: from, supplementary, target: target(changes) });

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
    support.mayQualify({
      source: source(),
      reference: source(),
      request: request(changes),
      target: { width: 1920, height: 1080, exact: framing === 'exact', framing },
      sourceSup,
      refSup: sourceSup,
    });

  it('keeps an HDR request possible until inspected facts rule it out', () => {
    expect(may()).toBe(true);
    expect(may({}, null)).toBe(true);
    expect(may({ range: 'hdr', gamut: 'rec2020', depth: 10 })).toBe(true);
    expect(may({ range: 'hdr', gamut: 'p3' })).toBe(false);
    expect(may({ range: 'hdr', gamut: 'srgb' }, null)).toBe(false);
    expect(may({ range: 'hdr', depth: 8 })).toBe(false);
    expect(may({ range: 'hdr', format: 'jpg' })).toBe(false);
    expect(may({ range: 'hdr', motion: 'animated' })).toBe(false);
    expect(may({ range: 'hdr', transparency: '#000000' })).toBe(false);
    expect(may({}, { ...pq10, range: 'sdr' })).toBe(false);
    expect(may({}, pq10, 'contain')).toBe(false);
    expect(may({}, pq10, 'exact')).toBe(false);
  });

  it('agrees across outputs, qualify, mayQualify, and job classification for HDR AVIF', () => {
    const limits = { maxAnimationFrames: 100, maxAnimationPixels: 1_000_000 };
    const hdrOutputs = support
      .outputs(source().facts, pq10, limits)
      .filter((output) => output.range === 'hdr');
    expect(hdrOutputs).toEqual([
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
    expect(support.outputs(source().facts, null, limits)).toEqual([]);

    const [declared] = hdrOutputs;
    expect(declared).toBeDefined();
    const qualified = qualify({
      format: declared!.format,
      motion: declared!.motion,
      range: declared!.range,
      gamut: declared!.gamut,
      depth: { kind: 'exact', depth: declared!.depth },
    });
    expect(qualified?.path).toBe('hdr-resize');
    expect(may({ range: 'hdr', gamut: 'rec2020', depth: 10 })).toBe(true);

    const job = jobFrom(qualified!);
    expect(support.classifyJob(job)).toEqual({
      kind: 'hdr-avif',
      output: { format: 'avif', bits: 10, toSdr: false },
    });

    expect(withoutHdr.outputs(source().facts, pq10, limits)).toEqual([]);
    expect(
      withoutHdr.qualify({ source: source(), supplementary: pq10, target: target() })
    ).toBeUndefined();
    expect(withoutHdr.classifyJob(job)).toBeUndefined();
  });

  it('rejects non-qualified HDR resize job mutations during dispatch', () => {
    const qualified = qualify()!;
    expect(
      support.classifyJob(jobFrom(qualified, source(), { path: 'sdr-resize' }))
    ).toBeUndefined();
    expect(
      support.classifyJob(jobFrom(qualified, source(), { width: 7680, contentWidth: 7680 }))
    ).toBeUndefined();
    expect(
      support.classifyJob(jobFrom(qualified, source(), { framing: 'contain', padding: '#000000' }))
    ).toBeUndefined();
    expect(
      support.classifyJob(jobFrom(qualified, source(), { contentWidth: 1000 }))
    ).toBeUndefined();
    expect(
      support.classifyJob(jobFrom(qualified, source(), { storedProfile: 'sdr-hq-2' }))
    ).toBeUndefined();
    expect(
      support.classifyJob(jobFrom(qualified, source(), { gamutOperation: 'convert' }))
    ).toBeUndefined();
    expect(
      support.classifyJob(jobFrom(qualified, source(), { alphaOperation: { kind: 'drop' } }))
    ).toBeUndefined();
    expect(
      support.classifyJob(jobFrom(qualified, source(), { depth: { kind: 'single', bits: 16 } }))
    ).toBeUndefined();
    expect(support.classifyJob(jobFrom(qualified, source(), { range: 'sdr' }))).toBeUndefined();
    expect(support.classifyJob(jobFrom(qualified, source(), { gamut: 'srgb' }))).toBeUndefined();
  });

  it('clamps outputs to configured animation limits even when per-call limits are wider and matches classifyJob', () => {
    const animated = source({
      model: 'animated-hdr-pq-avif',
      width: 512,
      height: 512,
      animation: { frames: 2, loop: 0, delaysMs: [100, 100] },
    });
    const tightFrames = { maxAnimationFrames: 1, maxAnimationPixels: 50_000_000 };
    const tightPixels = { maxAnimationFrames: 100, maxAnimationPixels: 512 * 512 };
    const tightFrameSupport = processingSupport(true, tightFrames);
    const tightPixelSupport = processingSupport(true, tightPixels);
    const wideLimits = { maxAnimationFrames: 100, maxAnimationPixels: 50_000_000 };

    const animatedResize = support.qualify({
      source: animated,
      supplementary: pq10,
      target: target({
        width: 256,
        height: 256,
        contentWidth: 256,
        contentHeight: 256,
        motion: 'animated',
      }),
    })!;
    const staticExtract = support.qualify({
      source: animated,
      supplementary: pq10,
      target: target({
        width: 512,
        height: 512,
        contentWidth: 512,
        contentHeight: 512,
        exactGeometry: true,
      }),
    })!;
    const animatedSdrWebp = support.qualify({
      source: animated,
      supplementary: pq10,
      target: target({
        width: 256,
        height: 256,
        contentWidth: 256,
        contentHeight: 256,
        format: 'webp',
        mimeType: 'image/webp',
        motion: 'animated',
        range: 'sdr',
        gamut: 'srgb',
      }),
    })!;

    const resizeJob = jobFrom(animatedResize, animated, {
      width: 256,
      height: 256,
      contentWidth: 256,
      contentHeight: 256,
    });
    const extractJob = jobFrom(staticExtract, animated, {
      width: 512,
      height: 512,
      contentWidth: 512,
      contentHeight: 512,
    });
    const webpJob = jobFrom(animatedSdrWebp, animated, {
      width: 256,
      height: 256,
      contentWidth: 256,
      contentHeight: 256,
    });

    expect(support.classifyJob(resizeJob)).toEqual({
      kind: 'hdr-avif',
      output: { format: 'avif', bits: 10, toSdr: false },
    });
    expect(support.classifyJob(webpJob)).toEqual({
      kind: 'hdr-avif',
      output: { format: 'webp', bits: 8, mimeType: 'image/webp' },
    });
    for (const constrained of [tightFrameSupport, tightPixelSupport]) {
      const clamped = constrained.outputs(animated.facts, pq10, wideLimits);
      expect(clamped.length).toBeGreaterThan(0);
      expect(clamped.every((o) => o.motion === 'static')).toBe(true);
      expect(constrained.classifyJob(resizeJob)).toBeUndefined();
      expect(constrained.classifyJob(webpJob)).toBeUndefined();
      expect(constrained.classifyJob(extractJob)).toEqual({
        kind: 'hdr-avif',
        output: { format: 'avif', bits: 10, toSdr: false },
      });
    }

    // Default processingSupport(true) also clamps outputs() to the default 95-frame ceiling
    // even when per-call limits advertise a higher hdrAnimation ceiling.
    const frames96 = source({
      model: 'animated-hdr-pq-avif',
      width: 512,
      height: 512,
      animation: { frames: 96, loop: 0, delaysMs: Array(96).fill(100) },
    });
    const widerCallLimits = {
      maxAnimationFrames: 500,
      maxAnimationPixels: 100_000_000,
      hdrAnimation: { maxAnimationFrames: 200, maxAnimationPixels: 100_000_000 },
    };
    const defaultClamped = support.outputs(frames96.facts, pq10, widerCallLimits);
    expect(defaultClamped.length).toBeGreaterThan(0);
    expect(defaultClamped.every((o) => o.motion === 'static')).toBe(true);
    expect(
      support.qualify({
        source: frames96,
        supplementary: pq10,
        target: target({
          width: 256,
          height: 256,
          contentWidth: 256,
          contentHeight: 256,
          motion: 'animated',
        }),
      })
    ).toBeUndefined();
  });

  it('agrees across outputs, qualify, mayQualify, and job classification for SDR sources', () => {
    const limits = { maxAnimationFrames: 100, maxAnimationPixels: 10_000_000 };
    const pngSource = source({
      model: 'sdr-png',
      mimeType: 'image/png',
      width: 1920,
      height: 1080,
      hasAlpha: true,
    });
    const sdr16: SupplementaryFacts = {
      range: 'sdr',
      gamut: 'p3',
      depth: { kind: 'single', bits: 16 },
      alpha: 'fractional',
    };
    const mimeByFormat = {
      jpg: 'image/jpeg',
      png: 'image/png',
      webp: 'image/webp',
      avif: 'image/avif',
      gif: 'image/gif',
    } as const;
    const declared = withoutHdr.outputs(pngSource.facts, sdr16, limits);
    const p3Static = { motion: 'static', range: 'sdr', gamut: 'p3' } as const;
    const d8 = { kind: 'single', bits: 8 } as const;
    const d16 = { kind: 'single', bits: 16 } as const;
    expect(declared).toEqual([
      { ...p3Static, format: 'jpg', depth: d8, alpha: 'opaque' },
      { ...p3Static, format: 'png', depth: d8, alpha: 'fractional' },
      { ...p3Static, format: 'png', depth: d8, alpha: 'opaque' },
      { ...p3Static, format: 'png', depth: d16, alpha: 'fractional' },
      { ...p3Static, format: 'png', depth: d16, alpha: 'opaque' },
      { ...p3Static, format: 'webp', depth: d8, alpha: 'fractional' },
      { ...p3Static, format: 'webp', depth: d8, alpha: 'opaque' },
      { ...p3Static, format: 'avif', depth: d8, alpha: 'fractional' },
      { ...p3Static, format: 'avif', depth: d8, alpha: 'opaque' },
    ]);
    for (const output of declared) {
      const transparency =
        output.format === 'jpg' || output.format === 'gif'
          ? ({ kind: 'coerce' } as const)
          : output.alpha === 'opaque'
            ? ({ kind: 'background', color: '#000000' } as const)
            : ({ kind: 'preserve-alpha', alpha: output.alpha } as const);
      const qualified = withoutHdr.qualify({
        source: pngSource,
        supplementary: sdr16,
        target: target({
          width: 960,
          height: 540,
          contentWidth: 960,
          contentHeight: 540,
          format: output.format,
          mimeType: mimeByFormat[output.format],
          motion: output.motion,
          range: output.range,
          gamut: output.gamut,
          depth: { kind: 'exact', depth: output.depth },
          transparency,
        }),
      });
      expect(
        qualified,
        `${output.format}:${output.gamut}:${JSON.stringify(output.depth)}:${output.alpha}`
      ).toBeDefined();
      expect(
        withoutHdr.mayQualify({
          source: pngSource,
          reference: pngSource,
          request: request({
            width: 960,
            format: output.format,
            motion: output.motion,
            range: output.range,
            gamut: output.gamut,
            depth:
              output.depth.kind === 'single' ? (output.depth.bits as 8 | 10 | 12 | 16) : 'auto',
            transparency:
              transparency.kind === 'coerce'
                ? 'coerce'
                : transparency.kind === 'background'
                  ? transparency.color
                  : 'inherit',
          }),
          target: { width: 960, height: 540, exact: false, framing: 'proportional' },
          sourceSup: sdr16,
          refSup: sdr16,
        })
      ).toBe(true);
      const job = jobFrom(qualified!, pngSource, {
        width: 960,
        height: 540,
        contentWidth: 960,
        contentHeight: 540,
      });
      expect(withoutHdr.classifyJob(job)).toEqual({
        kind: 'sdr',
        depthBits: output.depth.kind === 'single' ? output.depth.bits : 8,
      });
    }
  });
});
