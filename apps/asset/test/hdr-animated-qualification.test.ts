import { Effect, Layer, ManagedRuntime } from 'effect';
import { describe, expect, it } from 'vitest';
import {
  avifRepetitionArg,
  combineAlphaCoverage,
  durationsToDelaysMs,
  parseAvifAnimationHeader,
  parseAvifSequenceTiming,
} from '../src/adapters/native/index.js';
import { parseAuthority } from '../src/authority.js';
import { describeCapabilities } from '../src/capabilities/inspection/index.js';
import {
  type AcceptedSource,
  initialRenditionLimits,
  initialSourcePolicies,
  MandatoryInspection,
  normalizeRenditionRequest,
  processingSupport,
  type RenditionLimits,
  type RenditionProcessingJob,
  RenditionProcessor,
  SourceBytes,
  type SourceState,
  SourceStore,
  Sources,
  sourcesLayer,
  withoutHdrToolModels,
} from '../src/capabilities/sources/index.js';
import { authorityFixture } from './fixtures/authority.js';
import {
  controlledRenditionProcessor,
  controlledSources,
  unusedMaterializedBytesLayer,
  unusedPictureCropLayer,
  unusedSourceBytes,
} from './fixtures/controlled-sources.js';
import { capabilityTests, drivenAdapterUnitTests } from './helpers/tags.js';

const animatedPqSource: AcceptedSource = {
  sourceId: 'anim',
  layout: 'asset-layout-1',
  facts: {
    model: 'animated-hdr-pq-avif',
    mimeType: 'image/avif',
    width: 512,
    height: 512,
    byteLength: 4096,
    digest: 'a'.repeat(64),
    hasAlpha: true,
    orientation: 1,
    animation: { frames: 2, loop: 0, delaysMs: [120, 250] },
  },
};

const stateWith = (pending = false, source: AcceptedSource = animatedPqSource): SourceState => ({
  asset: {
    id: 'asset_anim',
    applicationId: 'user',
    assetType: 'picture',
    owner: { namespace: 'clerk', subject: 'owner' },
  },
  sourceSetRevision: '1',
  deliveryRevision: '1',
  defaultSourceId: 'anim',
  initialAnalysisSourceId: 'anim',
  sources: [source],
  candidates: [],
  nonterminalCandidateCount: 0,
  inspections: {
    anim: pending
      ? { status: 'pending', facts: null }
      : {
          status: 'inspected',
          facts: {
            range: 'hdr',
            gamut: 'rec2020',
            depth: { kind: 'single', bits: 10 },
            alpha: 'fractional',
          },
        },
  },
});

const animatedPq = (size: number, frames: number): AcceptedSource => ({
  ...animatedPqSource,
  facts: {
    ...animatedPqSource.facts,
    width: size,
    height: size,
    animation: { frames, loop: 0, delaysMs: Array.from({ length: frames }, () => 40) },
  },
});

async function deliver(
  query: Record<string, unknown>,
  pending = false,
  hdrTools = true,
  source: AcceptedSource = animatedPqSource,
  renditionLimits: RenditionLimits = initialRenditionLimits
) {
  const jobs: RenditionProcessingJob[] = [];
  const runtime = ManagedRuntime.make(
    sourcesLayer({ revision: 'rev-1', types: initialSourcePolicies, renditionLimits }).pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.succeed(SourceStore, controlledSources(stateWith(pending, source)).port),
          Layer.succeed(SourceBytes, unusedSourceBytes()),
          Layer.succeed(MandatoryInspection, { inspect: () => Effect.die('unused') }),
          unusedMaterializedBytesLayer,
          unusedPictureCropLayer,
          Layer.succeed(
            RenditionProcessor,
            controlledRenditionProcessor({
              support: processingSupport(hdrTools, renditionLimits),
              onJob: (job) => jobs.push(job),
            })
          )
        )
      )
    )
  );
  try {
    const parsed = normalizeRenditionRequest(query);
    if (parsed.kind !== 'valid') throw new Error(parsed.reason);
    const outcome = await runtime.runPromise(
      Sources.use((sources) => sources.deliver('asset_anim', parsed.request, { bytes: !pending }))
    );
    if (outcome.kind === 'rendition' && outcome.body)
      await runtime.runPromise(outcome.body.close());
    return { kind: outcome.kind, job: jobs[0] };
  } finally {
    await runtime.dispose();
  }
}

describe('animated PQ AVIF sequence header and timing parser', drivenAdapterUnitTests, () => {
  it('parses avifdec repeat count, timescale, and exact cumulative millisecond delays', () => {
    const sample = [
      ' * Repeat Count   : 2',
      ' * 30 timescales per second, 0.10 seconds (3 timescales), 3 frames',
      '   * Decoded frame [0] [pts 0.00 (0 timescales)] [duration 0.03 (1 timescales)] [64x64]',
      '   * Decoded frame [1] [pts 0.03 (1 timescales)] [duration 0.03 (1 timescales)] [64x64]',
      '   * Decoded frame [2] [pts 0.07 (2 timescales)] [duration 0.03 (1 timescales)] [64x64]',
    ].join('\n');

    expect(parseAvifAnimationHeader(sample, 3)).toEqual({ loop: 3, timescale: 30 });
    expect(parseAvifSequenceTiming(sample, 3, 64, 64)).toEqual({
      loop: 3,
      timescale: 30,
      durations: [1, 1, 1],
      delaysMs: [33, 34, 33],
    });
    expect(avifRepetitionArg(0)).toBe('infinite');
    expect(avifRepetitionArg(1)).toBe('0');
    expect(avifRepetitionArg(3)).toBe('2');
    expect(durationsToDelaysMs([3, 7], 10)).toEqual([300, 700]);
    expect(combineAlphaCoverage('opaque', 'binary')).toBe('binary');
    expect(combineAlphaCoverage('binary', 'fractional')).toBe('fractional');
  });

  it('rejects malformed or unrepresentable avifdec sequence metadata', () => {
    expect(
      parseAvifAnimationHeader(' * Repeat Count : Unknown\n * 10 timescales per second', 2)
    ).toBeUndefined();
    expect(
      parseAvifAnimationHeader(' * Repeat Count : 65535\n * 10 timescales per second', 2)
    ).toBeUndefined();
    expect(
      parseAvifAnimationHeader(' * Repeat Count : Infinite\n * 0 timescales per second', 2)
    ).toBeUndefined();
    expect(
      parseAvifSequenceTiming(
        [
          ' * Repeat Count : Infinite',
          ' * 10 timescales per second, 0.20 seconds (2 timescales), 2 frames',
          '   * Decoded frame [0] [pts 0.00 (0 timescales)] [duration 0.10 (1 timescales)] [64x64]',
          '   * Decoded frame [2] [pts 0.10 (1 timescales)] [duration 0.10 (1 timescales)] [64x64]',
        ].join('\n'),
        2,
        64,
        64
      )
    ).toBeUndefined();
    expect(
      parseAvifSequenceTiming(
        [
          ' * Repeat Count : Infinite',
          ' * 10 timescales per second, 0.20 seconds (2 timescales), 2 frames',
          '   * Decoded frame [0] [pts 0.00 (0 timescales)] [duration 0.10 (1 timescales)] [64x64]',
          '   * Decoded frame [1] [pts 0.10 (1 timescales)] [duration 0.10 (1 timescales)] [32x32]',
        ].join('\n'),
        2,
        64,
        64
      )
    ).toBeUndefined();
    expect(
      parseAvifSequenceTiming(
        [
          ' * Repeat Count : Infinite',
          ' * 10 timescales per second, 0.10 seconds (1 timescales), 2 frames',
          '   * Decoded frame [0] [pts 0.00 (0 timescales)] [duration 0.00 (0 timescales)] [64x64]',
          '   * Decoded frame [1] [pts 0.00 (0 timescales)] [duration 0.10 (1 timescales)] [64x64]',
        ].join('\n'),
        2,
        64,
        64
      )
    ).toBeUndefined();
    expect(durationsToDelaysMs([16777216], 1000)).toBeUndefined();
    // Two frames inside one millisecond cannot keep the Source's speed in whole milliseconds.
    expect(durationsToDelaysMs([1, 1], 2000)).toBeUndefined();
    expect(durationsToDelaysMs([1, 1, 1], 1500)).toBeUndefined();
    expect(durationsToDelaysMs([3, 3], 2000)).toEqual([2, 1]);
  });
});

describe('animated PQ AVIF qualification and policy', capabilityTests, () => {
  it('announces static qualified rows alongside an animated original-only row above animation limits', () => {
    const sup = stateWith().inspections!.anim!.facts;
    const snapshot = describeCapabilities({
      hdrTools: true,
      limits: { maxAnimationFrames: 1, maxAnimationPixels: 50000000 },
    })({
      assetId: 'asset_anim',
      deliveryRevision: '1',
      defaultSourceId: 'anim',
      sources: [
        {
          sourceId: 'anim',
          facts: animatedPqSource.facts,
          inspection: { status: 'inspected', facts: sup },
        },
      ],
    });
    expect(snapshot.capabilities.filter((row) => row.kind === 'original-only')).toEqual([
      expect.objectContaining({
        kind: 'original-only',
        format: 'avif',
        motion: 'animated',
        range: 'hdr',
        gamut: 'rec2020',
      }),
    ]);
    const qualified = snapshot.capabilities.filter((row) => row.kind === 'qualified');
    expect(qualified.map((row) => row.format).sort()).toEqual(['avif', 'avif', 'png', 'webp']);
    expect(qualified.every((row) => row.motion === 'static')).toBe(true);
    expect(snapshot.limits.map((entry) => entry.fits)).toEqual([['inside', 'cover', 'fill']]);
  });

  it('admits animated-hdr-pq-avif for pictures and strips it when HDR tools are absent', () => {
    const raw = authorityFixture();
    const parsed = parseAuthority(raw);
    expect(parsed.assetTypes.picture?.admission.sourceModels).toContain('animated-hdr-pq-avif');
    expect(withoutHdrToolModels(parsed.assetTypes.picture!).admission.sourceModels).not.toContain(
      'animated-hdr-pq-avif'
    );
  });

  it('announces static and animated HDR/SDR outputs within animation limits', () => {
    const sup = stateWith().inspections!.anim!.facts;
    const all = processingSupport(true).outputs(
      animatedPqSource.facts,
      sup,
      initialRenditionLimits
    );
    const hdrFits = ['inside', 'cover', 'fill'];
    const hdrAnimationLimits = { maxAnimationFrames: 95, maxAnimationPixels: 25000000 };
    expect(all).toEqual(
      expect.arrayContaining([
        {
          format: 'avif',
          motion: 'static',
          range: 'hdr',
          gamut: 'rec2020',
          depth: { kind: 'single', bits: 10 },
          alpha: 'fractional',
          fits: hdrFits,
        },
        {
          format: 'avif',
          motion: 'animated',
          range: 'hdr',
          gamut: 'rec2020',
          depth: { kind: 'single', bits: 10 },
          alpha: 'fractional',
          fits: hdrFits,
          animationLimits: hdrAnimationLimits,
        },
        {
          format: 'avif',
          motion: 'static',
          range: 'sdr',
          gamut: 'srgb',
          depth: { kind: 'single', bits: 12 },
          alpha: 'fractional',
          fits: hdrFits,
        },
        {
          format: 'avif',
          motion: 'animated',
          range: 'sdr',
          gamut: 'srgb',
          depth: { kind: 'single', bits: 12 },
          alpha: 'fractional',
          fits: hdrFits,
          animationLimits: hdrAnimationLimits,
        },
        {
          format: 'webp',
          motion: 'static',
          range: 'sdr',
          gamut: 'srgb',
          depth: { kind: 'single', bits: 8 },
          alpha: 'fractional',
          fits: hdrFits,
        },
        {
          format: 'webp',
          motion: 'animated',
          range: 'sdr',
          gamut: 'srgb',
          depth: { kind: 'single', bits: 8 },
          alpha: 'fractional',
          fits: hdrFits,
          animationLimits: hdrAnimationLimits,
        },
      ])
    );

    const tightFrames = { maxAnimationFrames: 1, maxAnimationPixels: 50000000 };
    const tightPixels = { maxAnimationFrames: 100, maxAnimationPixels: 512 * 512 };
    for (const clamped of [
      processingSupport(true).outputs(animatedPqSource.facts, sup, tightFrames),
      processingSupport(true, tightFrames).outputs(
        animatedPqSource.facts,
        sup,
        initialRenditionLimits
      ),
      processingSupport(true).outputs(animatedPqSource.facts, sup, tightPixels),
      processingSupport(true, tightPixels).outputs(
        animatedPqSource.facts,
        sup,
        initialRenditionLimits
      ),
    ]) {
      expect(clamped.length).toBeGreaterThan(0);
      expect(clamped.every((output) => output.motion === 'static')).toBe(true);
    }
  });

  it('selects animated HDR resize, static extraction, animated SDR AVIF, and animated SDR WebP', async () => {
    expect((await deliver({ w: '256' })).job).toMatchObject({
      path: 'hdr-resize',
      format: 'avif',
      motion: 'animated',
      range: 'hdr',
      width: 256,
    });
    expect((await deliver({ motion: 'static' })).job).toMatchObject({
      path: 'hdr-resize',
      format: 'avif',
      motion: 'static',
      range: 'hdr',
      width: 512,
    });
    expect((await deliver({ range: 'sdr', gamut: 'srgb' })).job).toMatchObject({
      path: 'hdr-to-sdr',
      format: 'avif',
      motion: 'animated',
      range: 'sdr',
      depth: { kind: 'single', bits: 12 },
    });
    expect((await deliver({ format: 'webp', range: 'sdr', gamut: 'srgb' })).job).toMatchObject({
      path: 'hdr-to-sdr',
      format: 'webp',
      motion: 'animated',
      range: 'sdr',
      depth: { kind: 'single', bits: 8 },
    });
    expect(
      (await deliver({ format: 'webp', range: 'sdr', gamut: 'srgb', motion: 'static' })).job
    ).toMatchObject({
      path: 'hdr-to-sdr',
      format: 'webp',
      motion: 'static',
    });
    expect(await deliver({ format: 'webp', range: 'sdr', gamut: 'srgb' }, true)).toEqual({
      kind: 'metadata-pending',
      job: undefined,
    });
    expect(await deliver({ format: 'webp', range: 'sdr', gamut: 'srgb' }, false, false)).toEqual({
      kind: 'unsupported',
      job: undefined,
    });
  });

  it('allows animated HDR delivery at the 95-frame / 25 MP boundary', async () => {
    const atLimit = animatedPq(512, 95);
    expect((await deliver({ w: '256' }, false, true, atLimit)).job).toMatchObject({
      path: 'hdr-resize',
      format: 'avif',
      motion: 'animated',
      width: 256,
    });
    expect(
      (await deliver({ format: 'webp', range: 'sdr', gamut: 'srgb' }, false, true, atLimit)).job
    ).toMatchObject({
      path: 'hdr-to-sdr',
      format: 'webp',
      motion: 'animated',
    });
  });

  it('keeps animated SDR WebP above 95 frames and 25 MP on the general animation limits', async () => {
    const sdrAnimated: AcceptedSource = {
      sourceId: 'anim',
      layout: 'asset-layout-1',
      facts: {
        model: 'animated-sdr-webp',
        mimeType: 'image/webp',
        width: 512,
        height: 512,
        byteLength: 4096,
        digest: 'b'.repeat(64),
        hasAlpha: true,
        orientation: 1,
        animation: { frames: 120, loop: 0, delaysMs: Array.from({ length: 120 }, () => 40) },
      },
    };
    const sdrSup = {
      range: 'sdr',
      gamut: 'srgb',
      depth: { kind: 'single', bits: 8 },
      alpha: 'fractional',
    } as const;
    const snapshot = describeCapabilities({ hdrTools: true })({
      assetId: 'asset_sdr_anim',
      deliveryRevision: '1',
      defaultSourceId: 'anim',
      sources: [
        {
          sourceId: 'anim',
          facts: sdrAnimated.facts,
          inspection: { status: 'inspected', facts: sdrSup },
        },
      ],
    });
    expect(
      snapshot.capabilities.some((row) => row.kind === 'qualified' && row.motion === 'animated')
    ).toBe(true);
    expect(snapshot.limits).toEqual([
      expect.objectContaining({ maxAnimationFrames: 10000, maxAnimationPixels: 50000000 }),
    ]);

    const jobs: RenditionProcessingJob[] = [];
    const runtime = ManagedRuntime.make(
      sourcesLayer({ revision: 'rev-1', types: initialSourcePolicies }).pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.succeed(
              SourceStore,
              controlledSources({
                ...stateWith(false, sdrAnimated),
                inspections: { anim: { status: 'inspected', facts: sdrSup } },
              }).port
            ),
            Layer.succeed(SourceBytes, unusedSourceBytes()),
            Layer.succeed(MandatoryInspection, { inspect: () => Effect.die('unused') }),
            unusedMaterializedBytesLayer,
            unusedPictureCropLayer,
            Layer.succeed(
              RenditionProcessor,
              controlledRenditionProcessor({
                support: processingSupport(true),
                onJob: (job) => jobs.push(job),
              })
            )
          )
        )
      )
    );
    try {
      const parsed = normalizeRenditionRequest({ w: '256' });
      if (parsed.kind !== 'valid') throw new Error(parsed.reason);
      const outcome = await runtime.runPromise(
        Sources.use((sources) => sources.deliver('asset_anim', parsed.request, { bytes: true }))
      );
      if (outcome.kind === 'rendition' && outcome.body)
        await runtime.runPromise(outcome.body.close());
      expect(jobs[0]).toMatchObject({
        path: 'sdr-resize',
        format: 'webp',
        motion: 'animated',
        width: 256,
      });
    } finally {
      await runtime.dispose();
    }
  });

  it('refuses animated delivery above the HDR animation limits while still allowing static extraction', async () => {
    const overLimits = [animatedPq(128, 96), animatedPq(540, 90)];
    for (const source of overLimits) {
      expect(await deliver({ range: 'sdr', gamut: 'srgb' }, false, true, source)).toEqual({
        kind: 'unsupported',
        job: undefined,
      });
      for (const pending of [false, true])
        for (const query of [
          { w: '64' },
          { w: '64', range: 'sdr', gamut: 'srgb' },
          { format: 'webp', range: 'sdr', gamut: 'srgb' },
        ])
          expect(await deliver(query, pending, true, source)).toEqual({
            kind: 'unsupported',
            job: undefined,
          });
      expect((await deliver({ motion: 'static' }, false, true, source)).job).toMatchObject({
        path: 'hdr-resize',
        format: 'avif',
        motion: 'static',
      });
      expect(
        (
          await deliver(
            { format: 'webp', range: 'sdr', gamut: 'srgb', motion: 'static' },
            false,
            true,
            source
          )
        ).job
      ).toMatchObject({
        path: 'hdr-to-sdr',
        format: 'webp',
        motion: 'static',
      });
    }
  });

  it('delivers longer animated HDR up to a higher configured ceiling', async () => {
    const limits: RenditionLimits = {
      ...initialRenditionLimits,
      hdrAnimation: { maxAnimationFrames: 190, maxAnimationPixels: 50000000 },
    };
    for (const query of [{ w: '256' }, { format: 'webp', range: 'sdr', gamut: 'srgb' }]) {
      expect((await deliver(query, false, true, animatedPq(512, 190), limits)).job).toMatchObject({
        motion: 'animated',
      });
      expect(await deliver(query, false, true, animatedPq(512, 191), limits)).toEqual({
        kind: 'unsupported',
        job: undefined,
      });
    }
  });

  it('advertises animated HDR picture crop limits separately from general animation limits in policy', async () => {
    const runtime = ManagedRuntime.make(
      sourcesLayer({ revision: 'rev-1', types: initialSourcePolicies }).pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.succeed(SourceStore, controlledSources(stateWith()).port),
            Layer.succeed(SourceBytes, unusedSourceBytes()),
            Layer.succeed(MandatoryInspection, { inspect: () => Effect.die('unused') }),
            unusedMaterializedBytesLayer,
            unusedPictureCropLayer,
            Layer.succeed(
              RenditionProcessor,
              controlledRenditionProcessor({ support: processingSupport(true) })
            )
          )
        )
      )
    );
    try {
      const outcome = await runtime.runPromise(
        Sources.use((sources) =>
          sources.policy({ namespace: 'clerk', subject: 'owner' }, 'picture')
        )
      );
      expect(outcome).toMatchObject({
        kind: 'policy',
        animation: { maxFrames: 10000, maxPixels: 50000000 },
        temporaryInput: {
          maxPixels: 16777216,
          maxGainMapPixels: 50000000,
          animation: { maxFrames: 95, maxPixels: 25000000 },
        },
      });
    } finally {
      await runtime.dispose();
    }
  });
});
