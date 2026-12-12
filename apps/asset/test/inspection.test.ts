import { Clock, Effect, Layer, ManagedRuntime } from 'effect';
import { TestClock } from 'effect/testing';
import { describe, expect, it } from 'vitest';
import {
  Inspection,
  InspectionFailure,
  InspectionStore,
  SupplementaryInspector,
  inspectionLayer,
  makeInspectionLayer,
  type InspectedAsset,
  type InspectionOutcome,
  type InspectionStorePort,
  type InspectionWork,
  type SupplementaryFacts,
} from '../src/capabilities/inspection/index.js';
import {
  defaultRenditionQualification,
  initialRenditionLimits,
  initialSourcePolicies,
  MandatoryInspection,
  normalizeRenditionRequest,
  RenditionProcessor,
  SourceBytes,
  Sources,
  SourceStore,
  sourcesLayer,
  type RenditionQualification,
  type SourceFacts,
  type SourceState,
} from '../src/capabilities/sources/index.js';
import {
  controlledRenditionProcessor,
  controlledSources,
  unusedMaterializedBytesLayer,
  unusedRenditionProcessorLayer,
} from './fixtures/controlled-sources.js';
import { capabilityTests } from './helpers/tags.js';

const jpeg = (width: number, height: number): SourceFacts => ({
  model: 'sdr-jpeg',
  mimeType: 'image/jpeg',
  width,
  height,
  byteLength: 100,
  digest: 'a'.repeat(64),
  hasAlpha: false,
  orientation: 1,
});
const complete: SupplementaryFacts = {
  range: 'sdr',
  gamut: 'srgb',
  depth: { kind: 'single', bits: 8 },
  alpha: 'opaque',
};
const unknown: SupplementaryFacts = { range: null, gamut: null, depth: null, alpha: null };

function harness(
  described: InspectedAsset | null,
  overrides: Partial<InspectionStorePort> = {},
  inspect: (work: InspectionWork) => Effect.Effect<InspectionOutcome, InspectionFailure> = () =>
    Effect.succeed({ kind: 'inspected', facts: complete })
) {
  const effects: string[] = [];
  const store: InspectionStorePort = {
    describe: () => Effect.succeed(described),
    claim: () =>
      Effect.sync(() => {
        effects.push('claim');
        return [];
      }),
    completed: (work, outcome) =>
      Effect.sync(() => {
        effects.push(`completed:${work.sourceId}:${outcome.kind}`);
      }),
    failed: (work) =>
      Effect.sync(() => {
        effects.push(`failed:${work.sourceId}`);
      }),
    pendingAlerts: () => Effect.succeed({ alerts: [], unroutable: 0 }),
    alerted: () => Effect.void,
    recover: () => Effect.succeed(false),
    ...overrides,
  };
  const runtime = ManagedRuntime.make(
    inspectionLayer.pipe(
      Layer.provide(unusedRenditionProcessorLayer),
      Layer.provide(
        Layer.merge(
          Layer.succeed(InspectionStore, store),
          Layer.succeed(SupplementaryInspector, {
            reserve: (work) =>
              Effect.sync(() => effects.push('reserve')).pipe(
                Effect.andThen(work),
                Effect.ensuring(Effect.sync(() => effects.push('release')))
              ),
            inspect,
          })
        )
      )
    )
  );
  return {
    effects,
    run: <A>(f: (inspection: Inspection['Service']) => Effect.Effect<A, InspectionFailure>) =>
      runtime
        .runPromise(
          Effect.gen(function* () {
            return yield* f(yield* Inspection);
          })
        )
        .finally(() => runtime.dispose()),
  };
}
const asset = (
  sources: InspectedAsset['sources'],
  deliveryRevision = '1',
  defaultSourceId: string | null = sources[0]?.sourceId ?? null
): InspectedAsset => ({ assetId: 'asset_1', deliveryRevision, defaultSourceId, sources });

/** Every jointly qualified conversion of a static 8-bit sRGB opaque JPEG, in canonical order.
 * Display-P3 16-bit PNG needs an unqualified 16-bit gamut conversion. */
function opaqueSrgbJpegRows(natives: readonly number[]) {
  const outputs = [
    ['avif', 'p3', 8],
    ['avif', 'srgb', 8],
    ['gif', 'srgb', 8],
    ['jpg', 'p3', 8],
    ['jpg', 'srgb', 8],
    ['png', 'p3', 8],
    ['png', 'srgb', 16],
    ['png', 'srgb', 8],
    ['webp', 'p3', 8],
    ['webp', 'srgb', 8],
  ] as const;
  return outputs.map(([format, gamut, bits]) => ({
    kind: 'qualified',
    format,
    motion: 'static',
    range: 'sdr',
    gamut,
    depth: { kind: 'single', bits },
    alpha: 'opaque',
    coverage: natives.map((nativeIndex) => ({ nativeIndex, limitsIndex: 0 })),
  }));
}

describe('byte-free capability reads', capabilityTests, () => {
  it('returns the canonical revision 0 snapshot for an empty nonterminal Asset', async () => {
    const result = await harness(asset([], '0')).run((i) => i.capabilities('asset_1'));
    expect(result).toEqual({
      kind: 'capabilities',
      snapshot: {
        assetId: 'asset_1',
        revision: '0',
        terminal: false,
        nativeCoverage: [],
        limits: [],
        capabilities: [],
      },
    });
  });

  it('describes the first accepted Source at its positive delivery revision before inspection', async () => {
    const result = await harness(
      asset([
        {
          sourceId: 'source_1',
          facts: jpeg(3840, 2160),
          inspection: { status: 'pending', facts: null },
        },
      ])
    ).run((i) => i.capabilities('asset_1'));
    expect(result).toEqual({
      kind: 'capabilities',
      snapshot: {
        assetId: 'asset_1',
        revision: '1',
        terminal: false,
        nativeCoverage: [{ width: 3840, height: 2160 }],
        limits: [],
        capabilities: [
          {
            kind: 'original-only',
            format: 'jpg',
            motion: 'static',
            range: null,
            gamut: null,
            depth: null,
            alpha: 'opaque',
            coverage: [{ nativeIndex: 0, limitsIndex: null }],
          },
        ],
      },
    });
  });

  it('groups equal joint facts, deduplicates native sizes and keeps a failed Default from hiding others', async () => {
    const animated: SourceFacts = {
      ...jpeg(512, 512),
      model: 'animated-sdr-webp',
      mimeType: 'image/webp',
      hasAlpha: true,
      animation: { frames: 2, loop: 0, delaysMs: [10, 10] },
    };
    const result = await harness(
      asset([
        {
          sourceId: 'source_d',
          facts: jpeg(1920, 1080),
          inspection: { status: 'failed', facts: null },
        },
        {
          sourceId: 'source_b',
          facts: jpeg(3840, 2160),
          inspection: { status: 'inspected', facts: complete },
        },
        {
          sourceId: 'source_c',
          facts: jpeg(1920, 1080),
          inspection: { status: 'inspected', facts: complete },
        },
        {
          sourceId: 'source_a',
          facts: animated,
          inspection: {
            status: 'inspected',
            facts: { ...complete, gamut: null, alpha: 'binary' },
          },
        },
      ])
    ).run((i) => i.capabilities('asset_1'));
    if (result.kind !== 'capabilities') throw new Error('Expected capabilities');
    expect(result.snapshot.nativeCoverage).toEqual([
      { width: 512, height: 512 },
      { width: 1920, height: 1080 },
      { width: 3840, height: 2160 },
    ]);
    expect(result.snapshot.limits).toEqual([
      {
        maxWidth: initialRenditionLimits.maxWidth,
        maxHeight: initialRenditionLimits.maxHeight,
        maxPixels: initialRenditionLimits.maxPixels,
        maxAnimationFrames: initialRenditionLimits.maxAnimationFrames,
        maxAnimationPixels: initialRenditionLimits.maxAnimationPixels,
        maxOutputBytes: initialRenditionLimits.maxOutputBytes,
        fits: ['inside', 'contain', 'cover', 'fill'],
      },
    ]);
    expect(result.snapshot.capabilities).toEqual([
      {
        kind: 'original-only',
        format: 'jpg',
        motion: 'static',
        range: null,
        gamut: null,
        depth: null,
        alpha: 'opaque',
        coverage: [{ nativeIndex: 1, limitsIndex: null }],
      },
      {
        kind: 'original-only',
        format: 'webp',
        motion: 'animated',
        range: 'sdr',
        gamut: null,
        depth: { kind: 'single', bits: 8 },
        alpha: 'binary',
        coverage: [{ nativeIndex: 0, limitsIndex: null }],
      },
      ...opaqueSrgbJpegRows([1, 2]),
    ]);
  });

  it('publishes configured operational limits on qualified conversion rows', async () => {
    const customLimits = {
      maxWidth: 4096,
      maxHeight: 2160,
      maxPixels: 8847360,
      maxAnimationFrames: 500,
      maxAnimationPixels: 20000000,
      maxOutputBytes: 1024 * 1024,
    };
    const runtime = ManagedRuntime.make(
      makeInspectionLayer(customLimits).pipe(
        Layer.provide(unusedRenditionProcessorLayer),
        Layer.provide(
          Layer.merge(
            Layer.succeed(InspectionStore, {
              describe: () =>
                Effect.succeed(
                  asset([
                    {
                      sourceId: 'source_1',
                      facts: jpeg(3840, 2160),
                      inspection: { status: 'inspected', facts: complete },
                    },
                  ])
                ),
              claim: () => Effect.succeed([]),
              completed: () => Effect.void,
              failed: () => Effect.void,
              pendingAlerts: () => Effect.succeed({ alerts: [], unroutable: 0 }),
              alerted: () => Effect.void,
              recover: () => Effect.succeed(false),
            }),
            Layer.succeed(SupplementaryInspector, {
              reserve: (work) => work,
              inspect: () => Effect.die('unused'),
            })
          )
        )
      )
    );
    try {
      const result = await runtime.runPromise(Inspection.use((i) => i.capabilities('asset_1')));
      expect(result).toEqual({
        kind: 'capabilities',
        snapshot: {
          assetId: 'asset_1',
          revision: '1',
          terminal: false,
          nativeCoverage: [{ width: 3840, height: 2160 }],
          limits: [{ ...customLimits, fits: ['inside', 'contain', 'cover', 'fill'] }],
          capabilities: opaqueSrgbJpegRows([0]),
        },
      });
    } finally {
      await runtime.dispose();
    }
  });

  it('lists the joint transparency, gamut and depth conversions of a Display-P3 PNG with fractional alpha', async () => {
    const result = await harness(
      asset([
        {
          sourceId: 'source_1',
          facts: { ...jpeg(1920, 1080), model: 'sdr-png', mimeType: 'image/png', hasAlpha: true },
          inspection: {
            status: 'inspected',
            facts: { ...complete, gamut: 'p3', alpha: 'fractional' },
          },
        },
      ])
    ).run((i) => i.capabilities('asset_1'));
    if (result.kind !== 'capabilities') throw new Error('Expected capabilities');
    const rows = result.snapshot.capabilities.map((row) => {
      expect(row).toMatchObject({ kind: 'qualified', motion: 'static', range: 'sdr' });
      const bits = row.depth?.kind === 'single' ? row.depth.bits : null;
      const limits = row.coverage.map((entry) => entry.limitsIndex).join();
      return `${row.format} ${row.gamut} ${bits} ${row.alpha} ${limits}`;
    });
    expect(rows).toEqual([
      'avif p3 8 fractional 0',
      'avif p3 8 opaque 0',
      'avif srgb 8 fractional 0',
      'avif srgb 8 opaque 0',
      'gif srgb 8 binary 0',
      'gif srgb 8 opaque 0',
      'jpg p3 8 opaque 0',
      'jpg srgb 8 opaque 0',
      'png p3 16 fractional 0',
      'png p3 16 opaque 0',
      'png p3 8 fractional 0',
      'png p3 8 opaque 0',
      'png srgb 8 fractional 0',
      'png srgb 8 opaque 0',
      'webp p3 8 fractional 0',
      'webp p3 8 opaque 0',
      'webp srgb 8 fractional 0',
      'webp srgb 8 opaque 0',
    ]);
  });

  it.each([
    ['WebP and GIF for whole-centisecond delays above 10 ms', [100, 40], ['gif', 'webp'], []],
    ['only WebP for delays GIF rounds', [15, 100], ['webp'], []],
    [
      'only GIF for delays WebP rewrites, beside the exact animated Source',
      [10, 0],
      ['gif'],
      ['animated webp srgb 8 binary'],
    ],
  ])(
    'lists first-frame static rows and timing-preserving animated rows: %s',
    async (_name, delaysMs, animatedFormats, originalOnly) => {
      const result = await harness(
        asset([
          {
            sourceId: 'source_1',
            facts: {
              ...jpeg(512, 512),
              model: 'animated-sdr-webp',
              mimeType: 'image/webp',
              hasAlpha: true,
              animation: { frames: 2, loop: 3, delaysMs },
            },
            inspection: { status: 'inspected', facts: { ...complete, alpha: 'binary' } },
          },
        ])
      ).run((i) => i.capabilities('asset_1'));
      if (result.kind !== 'capabilities') throw new Error('Expected capabilities');
      const label = (row: (typeof result.snapshot.capabilities)[number]) => {
        expect(row).toMatchObject({ range: 'sdr' });
        const bits = row.depth?.kind === 'single' ? row.depth.bits : null;
        return `${row.motion} ${row.format} ${row.gamut} ${bits} ${row.alpha}`;
      };
      const native = result.snapshot.capabilities.filter((row) => row.kind === 'original-only');
      expect(native.map(label)).toEqual(originalOnly);
      for (const row of native)
        expect(row.coverage).toEqual([{ nativeIndex: 0, limitsIndex: null }]);
      const rows = result.snapshot.capabilities
        .filter((row) => row.kind === 'qualified')
        .map(label);
      expect(rows.filter((row) => row.startsWith('animated'))).toEqual(
        animatedFormats
          .flatMap((format) => [
            `animated ${format} p3 8 binary`,
            `animated ${format} p3 8 opaque`,
            `animated ${format} srgb 8 binary`,
            `animated ${format} srgb 8 opaque`,
          ])
          .filter((row) => !row.startsWith('animated gif p3'))
      );
      expect(rows.filter((row) => row.startsWith('static'))).toEqual([
        'static avif p3 8 binary',
        'static avif p3 8 opaque',
        'static avif srgb 8 binary',
        'static avif srgb 8 opaque',
        'static gif srgb 8 binary',
        'static gif srgb 8 opaque',
        'static jpg p3 8 opaque',
        'static jpg srgb 8 opaque',
        'static png p3 8 binary',
        'static png p3 8 opaque',
        'static png srgb 16 binary',
        'static png srgb 16 opaque',
        'static png srgb 8 binary',
        'static png srgb 8 opaque',
        'static webp p3 8 binary',
        'static webp p3 8 opaque',
        'static webp srgb 8 binary',
        'static webp srgb 8 opaque',
      ]);
    }
  );

  it('lists first-frame rows and the exact animated Source for an animation beyond the configured animation limits', async () => {
    const runtime = ManagedRuntime.make(
      makeInspectionLayer({ maxAnimationFrames: 1 }).pipe(
        Layer.provide(unusedRenditionProcessorLayer),
        Layer.provide(
          Layer.merge(
            Layer.succeed(InspectionStore, {
              describe: () =>
                Effect.succeed(
                  asset([
                    {
                      sourceId: 'source_1',
                      facts: {
                        ...jpeg(512, 512),
                        model: 'animated-sdr-webp',
                        mimeType: 'image/webp',
                        animation: { frames: 2, loop: 0, delaysMs: [100, 100] },
                      },
                      inspection: { status: 'inspected', facts: complete },
                    },
                  ])
                ),
              claim: () => Effect.succeed([]),
              completed: () => Effect.void,
              failed: () => Effect.void,
              pendingAlerts: () => Effect.succeed({ alerts: [], unroutable: 0 }),
              alerted: () => Effect.void,
              recover: () => Effect.succeed(false),
            }),
            Layer.succeed(SupplementaryInspector, {
              reserve: (work) => work,
              inspect: () => Effect.die('unused'),
            })
          )
        )
      )
    );
    try {
      const result = await runtime.runPromise(Inspection.use((i) => i.capabilities('asset_1')));
      if (result.kind !== 'capabilities') throw new Error('Expected capabilities');
      const [native, ...qualified] = result.snapshot.capabilities;
      expect(native).toEqual({
        kind: 'original-only',
        format: 'webp',
        motion: 'animated',
        range: 'sdr',
        gamut: 'srgb',
        depth: { kind: 'single', bits: 8 },
        alpha: 'opaque',
        coverage: [{ nativeIndex: 0, limitsIndex: null }],
      });
      expect(qualified.length).toBeGreaterThan(0);
      for (const row of qualified)
        expect(row).toMatchObject({ kind: 'qualified', motion: 'static' });
    } finally {
      await runtime.dispose();
    }
  });

  it('keeps a 16-bit Rec. 2020 PNG in its own primaries', async () => {
    const result = await harness(
      asset([
        {
          sourceId: 'source_1',
          facts: { ...jpeg(1920, 1080), model: 'sdr-png', mimeType: 'image/png' },
          inspection: {
            status: 'inspected',
            facts: { ...complete, gamut: 'rec2020', depth: { kind: 'single', bits: 16 } },
          },
        },
      ])
    ).run((i) => i.capabilities('asset_1'));
    if (result.kind !== 'capabilities') throw new Error('Expected capabilities');
    expect(
      result.snapshot.capabilities.map(
        (row) =>
          `${row.format} ${row.gamut} ${row.depth?.kind === 'single' ? row.depth.bits : null}`
      )
    ).toEqual([
      'avif rec2020 8',
      'jpg rec2020 8',
      'png rec2020 16',
      'png rec2020 8',
      'webp rec2020 8',
    ]);
  });

  it('treats unknown, deleted and unavailable Assets as lifecycle unavailability', async () => {
    expect(await harness(null).run((i) => i.capabilities('asset_1'))).toEqual({
      kind: 'unavailable',
    });
    expect(await harness(null).run((i) => i.metadata('asset_1'))).toEqual({ kind: 'unavailable' });
    expect(await harness(asset([], '0')).run((i) => i.metadata('asset_1'))).toEqual({
      kind: 'unavailable',
    });
  });
});

describe('byte-free Default metadata', capabilityTests, () => {
  const only = (
    inspection: InspectedAsset['sources'][number]['inspection'],
    facts = jpeg(4000, 3000)
  ) => asset([{ sourceId: 'source_1', facts, inspection }], '2');

  it('reports pending inspection with a bounded truthful retry hint', async () => {
    const now = 1_000_000;
    const clocks = ManagedRuntime.make(TestClock.layer());
    const clock = await clocks
      .runPromise(TestClock.setTime(now).pipe(Effect.andThen(Clock.Clock)))
      .finally(() => clocks.dispose());
    const pending = (retryAt?: number) =>
      harness(
        only({ status: 'pending', ...(retryAt === undefined ? {} : { retryAt }), facts: null })
      ).run((i) => i.metadata('asset_1').pipe(Effect.provideService(Clock.Clock, clock)));
    expect(await pending(now + 9_200)).toEqual({ kind: 'pending', retryAfterSeconds: 10 });
    expect(await pending(now + 9_000)).toEqual({ kind: 'pending', retryAfterSeconds: 9 });
    expect(await pending(now - 60_000)).toEqual({ kind: 'pending', retryAfterSeconds: 1 });
    expect(await pending(now + 3_600_000)).toEqual({ kind: 'pending', retryAfterSeconds: 30 });
    expect(await pending()).toEqual({ kind: 'pending', retryAfterSeconds: 1 });
  });

  it('distinguishes terminal uninspectable Sources from exhausted technical inspection', async () => {
    expect(
      await harness(only({ status: 'uninspectable', facts: null })).run((i) =>
        i.metadata('asset_1')
      )
    ).toEqual({ kind: 'uninspectable' });
    expect(
      await harness(only({ status: 'failed', facts: null })).run((i) => i.metadata('asset_1'))
    ).toEqual({ kind: 'failed' });
  });

  it('returns ready reference facts and current capabilities after complete inspection', async () => {
    const result = await harness(only({ status: 'inspected', facts: complete })).run((i) =>
      i.metadata('asset_1')
    );
    if (result.kind !== 'metadata') throw new Error('Expected metadata');
    expect(result.metadata).toEqual({
      assetId: 'asset_1',
      revision: '2',
      readiness: 'ready',
      width: 4000,
      height: 3000,
      format: 'jpg',
      motion: 'static',
      range: 'sdr',
      gamut: 'srgb',
      depth: { kind: 'single', bits: 8 },
      alpha: 'opaque',
      capabilities: expect.objectContaining({
        revision: '2',
        nativeCoverage: [{ width: 4000, height: 3000 }],
      }),
    });
  });

  it('returns explicit unknowns as original-only readiness and keeps verified intake facts', async () => {
    const result = await harness(
      only({ status: 'inspected', facts: unknown }, { ...jpeg(4000, 3000), hasAlpha: true })
    ).run((i) => i.metadata('asset_1'));
    if (result.kind !== 'metadata') throw new Error('Expected metadata');
    expect(result.metadata).toMatchObject({
      readiness: 'original-only',
      format: 'jpg',
      motion: 'static',
      range: null,
      gamut: null,
      depth: null,
      alpha: null,
    });
  });

  it('keeps prior usable facts during reinspection and after a later failure', async () => {
    for (const status of ['pending', 'failed', 'uninspectable'] as const) {
      const result = await harness(only({ status, facts: complete })).run((i) =>
        i.metadata('asset_1')
      );
      expect(result).toMatchObject({ kind: 'metadata', metadata: { readiness: 'ready' } });
    }
  });

  it('uses the Default Source rather than another ready Source', async () => {
    const result = await harness(
      asset(
        [
          {
            sourceId: 'source_ready',
            facts: jpeg(800, 600),
            inspection: { status: 'inspected', facts: complete },
          },
          {
            sourceId: 'source_default',
            facts: jpeg(4000, 3000),
            inspection: { status: 'failed', facts: null },
          },
        ],
        '3',
        'source_default'
      )
    ).run((i) => i.metadata('asset_1'));
    expect(result).toEqual({ kind: 'failed' });
  });
});

describe('asynchronous supplementary inspection', capabilityTests, () => {
  const work = (sourceId: string): InspectionWork => ({
    id: `inspection:${sourceId}`,
    assetId: 'asset_1',
    sourceId,
    facts: jpeg(100, 100),
    leaseId: `lease-${sourceId}`,
    attempts: 1,
  });

  it('persists facts and terminal outcomes and leaves technical failures durably retryable', async () => {
    const ready = [work('ready'), work('unsupported'), work('broken')];
    const h = harness(
      null,
      {
        claim: (limit) => Effect.succeed(ready.splice(0, limit)),
      },
      (claimed) =>
        claimed.sourceId === 'ready'
          ? Effect.succeed({ kind: 'inspected', facts: complete })
          : claimed.sourceId === 'unsupported'
            ? Effect.succeed({ kind: 'uninspectable' })
            : Effect.fail(new InspectionFailure({ operation: 'inspect', cause: null }))
    );
    expect(await h.run((i) => i.run(5))).toEqual({ completed: 2, failed: 1 });
    expect(h.effects.filter((effect) => !['reserve', 'release'].includes(effect))).toEqual([
      'completed:ready:inspected',
      'completed:unsupported:uninspectable',
      'failed:broken',
    ]);
  });

  it('claims each Source only while its inspection slot is held', async () => {
    const ready = [work('first')];
    const h = harness(null, {
      claim: (limit) =>
        Effect.sync(() => {
          h.effects.push('claim');
          return ready.splice(0, limit);
        }),
    });
    expect(await h.run((i) => i.run(3))).toEqual({ completed: 1, failed: 0 });
    expect(h.effects).toEqual([
      'reserve',
      'claim',
      'completed:first:inspected',
      'release',
      'reserve',
      'claim',
      'release',
    ]);
  });
});

describe('rendition qualification owner', capabilityTests, () => {
  const declines: RenditionQualification = {
    qualify: () => undefined,
    mayQualify: () => false,
    outputs: () => [],
  };
  const sourceState = (facts: SourceFacts): SourceState => ({
    asset: { id: 'asset_1', applicationId: 'wallpaper', assetType: 'wallpaper', owner },
    sourceSetRevision: '1',
    deliveryRevision: '1',
    defaultSourceId: 'd',
    initialAnalysisSourceId: 'd',
    sources: [{ sourceId: 'd', layout: 'asset-layout-1', facts }],
    candidates: [],
    nonterminalCandidateCount: 0,
    inspections: { d: { status: 'inspected', facts: complete } },
  });
  const owner = { namespace: 'clerk', subject: 'owner' };

  it.each([
    ['the built-in declaration', defaultRenditionQualification, 'rendition', true],
    ['a declaration that qualifies nothing', declines, 'unsupported', false],
  ] as const)(
    'gives delivery and published capabilities %s from the rendition processor',
    async (_, qualification, delivered, published) => {
      const facts = jpeg(3840, 2160);
      const state = sourceState(facts);
      const runtime = ManagedRuntime.make(
        Layer.merge(
          sourcesLayer({ revision: 'r', types: initialSourcePolicies }),
          inspectionLayer
        ).pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.succeed(RenditionProcessor, controlledRenditionProcessor({ qualification })),
              Layer.succeed(SourceStore, controlledSources(state).port),
              Layer.succeed(SourceBytes, {
                put: () => Effect.die('unused'),
                prepare: () => Effect.die('unused'),
                read: () =>
                  Effect.succeed({
                    bytes: (async function* () {
                      yield new Uint8Array(1);
                    })(),
                    close: () => Effect.void,
                    closed: Effect.void,
                  }),
              }),
              unusedMaterializedBytesLayer,
              Layer.succeed(MandatoryInspection, { inspect: () => Effect.die('unused') }),
              Layer.succeed(InspectionStore, {
                describe: () =>
                  Effect.succeed({
                    assetId: 'asset_1',
                    deliveryRevision: '1',
                    defaultSourceId: 'd',
                    sources: [
                      {
                        sourceId: 'd',
                        facts,
                        inspection: { status: 'inspected', facts: complete },
                      },
                    ],
                  }),
                claim: () => Effect.succeed([]),
                completed: () => Effect.void,
                failed: () => Effect.void,
                pendingAlerts: () => Effect.succeed({ alerts: [], unroutable: 0 }),
                alerted: () => Effect.void,
                recover: () => Effect.succeed(false),
              }),
              Layer.succeed(SupplementaryInspector, {
                reserve: (work) => work,
                inspect: () => Effect.die('unused'),
              })
            )
          )
        )
      );
      try {
        const request = normalizeRenditionRequest({ w: '1920', format: 'webp' });
        if (request.kind !== 'valid') throw new Error(request.reason);
        const outcome = await runtime.runPromise(
          Sources.use((sources) => sources.deliver('asset_1', request.request, { bytes: false }))
        );
        expect(outcome.kind).toBe(delivered);
        const capabilities = await runtime.runPromise(
          Inspection.use((inspection) => inspection.capabilities('asset_1'))
        );
        if (capabilities.kind !== 'capabilities') throw new Error('Expected capabilities');
        expect(
          capabilities.snapshot.capabilities.some(
            (row) => row.kind === 'qualified' && row.format === 'webp'
          )
        ).toBe(published);
      } finally {
        await runtime.dispose();
      }
    }
  );
});
