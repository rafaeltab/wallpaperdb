import { Effect, Layer, ManagedRuntime } from 'effect';
import { describe, expect, it } from 'vitest';
import {
  type AcceptedSource,
  decideMaterialization,
  initialRenditionLimits,
  initialSourcePolicies,
  MandatoryInspection,
  normalizeRenditionRequest,
  processingSupport,
  type RenditionProcessingJob,
  RenditionProcessor,
  SourceBytes,
  type SourceState,
  SourceStore,
  Sources,
  sourcesLayer,
} from '../src/capabilities/sources/index.js';
import {
  controlledRenditionProcessor,
  controlledSources,
  unusedMaterializedBytesLayer,
  unusedPictureCropLayer,
} from './fixtures/controlled-sources.js';
import { capabilityTests } from './helpers/tags.js';

const gainMapSource = (width = 384, height = 512): AcceptedSource => ({
  sourceId: 'photo',
  layout: 'asset-layout-1',
  facts: {
    model: 'gain-map-iso-jpeg',
    mimeType: 'image/jpeg',
    width,
    height,
    byteLength: 3,
    digest: 'a'.repeat(64),
    hasAlpha: false,
    orientation: 1,
  },
});
const stateWith = (gamut: 'srgb' | 'p3' | 'rec2020', width = 384, height = 512): SourceState => ({
  asset: {
    id: 'asset_1',
    applicationId: 'user',
    assetType: 'picture',
    owner: { namespace: 'clerk', subject: 'owner' },
  },
  sourceSetRevision: '3',
  deliveryRevision: '7',
  defaultSourceId: 'photo',
  initialAnalysisSourceId: 'photo',
  sources: [gainMapSource(width, height)],
  candidates: [],
  nonterminalCandidateCount: 0,
  inspections: {
    photo: {
      status: 'inspected',
      facts: {
        range: 'hdr',
        gamut,
        depth: { kind: 'gain-map', baseBits: 8, mapBits: 8 },
        alpha: 'opaque',
      },
    },
  },
});

async function jobFor(
  query: Record<string, unknown>,
  gamut: 'srgb' | 'p3' | 'rec2020' = 'p3',
  hdrTools = false,
  bytes = true,
  size?: { readonly width: number; readonly height: number }
) {
  const jobs: RenditionProcessingJob[] = [];
  const state = stateWith(gamut, size?.width, size?.height);
  const runtime = ManagedRuntime.make(
    sourcesLayer({ revision: 'revision-1', types: initialSourcePolicies }).pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.succeed(SourceStore, controlledSources(state).port),
          Layer.succeed(SourceBytes, {
            put: () => Effect.die('unused'),
            readCandidate: () => Effect.die('unused'),
            prepare: () => Effect.die('unused'),
            read: () => Effect.die('unused'),
          }),
          Layer.succeed(MandatoryInspection, { inspect: () => Effect.die('unused') }),
          unusedMaterializedBytesLayer,
          unusedPictureCropLayer,
          Layer.succeed(
            RenditionProcessor,
            controlledRenditionProcessor({
              support: processingSupport(hdrTools),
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
      Sources.use((sources) => sources.deliver('asset_1', parsed.request, { bytes }))
    );
    if (outcome.kind === 'rendition' && outcome.body)
      await runtime.runPromise(outcome.body.close());
    return { kind: outcome.kind, job: jobs[0] };
  } finally {
    await runtime.dispose();
  }
}

const display = { format: 'webp', range: 'sdr', gamut: 'srgb' };

describe('gain-map authored SDR base selection', capabilityTests, () => {
  it('resolves an SDR WebP request for a gain-map JPEG to its authored base and agrees with outputs and dispatch', async () => {
    for (const hdrTools of [false, true]) {
      const support = processingSupport(hdrTools);
      const declared = support.outputs(
        gainMapSource().facts,
        stateWith('p3').inspections!.photo!.facts,
        initialRenditionLimits
      );
      expect(declared).toEqual([
        {
          format: 'webp',
          motion: 'static',
          range: 'sdr',
          gamut: 'srgb',
          depth: { kind: 'single', bits: 8 },
          alpha: 'opaque',
          fits: ['inside', 'cover', 'fill'],
        },
      ]);
      for (const query of [display, { ...display, w: '192' }]) {
        const { kind, job } = await jobFor(query, 'p3', hdrTools);
        expect(kind).toBe('rendition');
        expect(job).toMatchObject({
          sourceId: 'photo',
          path: 'embedded-sdr-base',
          format: 'webp',
          mimeType: 'image/webp',
          range: 'sdr',
          gamut: 'srgb',
          depth: { kind: 'single', bits: 8 },
          alpha: 'opaque',
          gamutOperation: 'convert',
        });
        expect(support.classifyJob(job!)).toEqual({ kind: 'gain-map-base' });
      }
    }
  });

  it('keeps the samples of a base that is already sRGB and admits bases above 16 MP', async () => {
    expect((await jobFor(display, 'srgb')).job).toMatchObject({
      path: 'embedded-sdr-base',
      gamutOperation: 'keep',
    });
    expect(
      (await jobFor({ ...display, w: '1920' }, 'p3', false, true, { width: 5000, height: 4000 }))
        .kind
    ).toBe('rendition');
  });

  it('rejects enlargement, other primaries, lossy formats, and HDR resizes', async () => {
    const support = processingSupport(false);
    expect(await jobFor({ ...display, w: '400' })).toEqual({ kind: 'unsupported', job: undefined });
    expect(await jobFor(display, 'rec2020')).toEqual({ kind: 'unsupported', job: undefined });
    expect(await jobFor({ ...display, format: 'jpg' })).toEqual({
      kind: 'unsupported',
      job: undefined,
    });
    expect(await jobFor({ w: '192' }, 'p3', true)).toEqual({ kind: 'unsupported', job: undefined });
    const valid = (await jobFor(display, 'p3')).job;
    expect(valid && support.classifyJob(valid)).toEqual({ kind: 'gain-map-base' });
    expect(valid && support.classifyJob({ ...valid, storedProfile: 'sdr-hq-1' })).toEqual({
      kind: 'gain-map-base',
    });
    expect(valid && support.classifyJob({ ...valid, storedProfile: 'sdr-hq-2' })).toBeUndefined();
    expect(valid && support.classifyJob({ ...valid, alpha: 'fractional' })).toBeUndefined();
    expect(
      valid && support.classifyJob({ ...valid, width: 385, contentWidth: 385 })
    ).toBeUndefined();
  });

  it('delivers the gain-map JPEG itself, without processing, when nothing is changed', async () => {
    expect(await jobFor({}, 'p3', false, false)).toEqual({ kind: 'rendition', job: undefined });
  });

  it('reports metadata-pending while inspection is unfinished only when the authored base could satisfy the request', async () => {
    const pendingState: SourceState = {
      ...stateWith('p3'),
      inspections: { photo: { status: 'pending', facts: null } },
    };
    const pendingKind = async (query: Record<string, unknown>) => {
      const runtime = ManagedRuntime.make(
        sourcesLayer({ revision: 'revision-1', types: initialSourcePolicies }).pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.succeed(SourceStore, controlledSources(pendingState).port),
              Layer.succeed(SourceBytes, {
                put: () => Effect.die('unused'),
                readCandidate: () => Effect.die('unused'),
                prepare: () => Effect.die('unused'),
                read: () => Effect.die('unused'),
              }),
              Layer.succeed(MandatoryInspection, { inspect: () => Effect.die('unused') }),
              unusedMaterializedBytesLayer,
              unusedPictureCropLayer,
              Layer.succeed(
                RenditionProcessor,
                controlledRenditionProcessor({ support: processingSupport(false) })
              )
            )
          )
        )
      );
      try {
        const parsed = normalizeRenditionRequest(query);
        if (parsed.kind !== 'valid') throw new Error(parsed.reason);
        return (
          await runtime.runPromise(
            Sources.use((sources) => sources.deliver('asset_1', parsed.request, { bytes: false }))
          )
        ).kind;
      } finally {
        await runtime.dispose();
      }
    };

    expect(await pendingKind({ format: 'webp', range: 'sdr', gamut: 'srgb', w: '192' })).toBe(
      'metadata-pending'
    );
    expect(await pendingKind({ format: 'webp', range: 'sdr', gamut: 'inherit', w: '192' })).toBe(
      'metadata-pending'
    );
    expect(await pendingKind({ format: 'webp', range: 'sdr', gamut: 'preserve', w: '192' })).toBe(
      'metadata-pending'
    );
    // Omitted format inherits the JPEG source format, which embedded-sdr-base never writes.
    expect(await pendingKind({ range: 'sdr', gamut: 'srgb', w: '192' })).toBe('unsupported');
    expect(await pendingKind({ format: 'webp', range: 'sdr', gamut: 'p3', w: '192' })).toBe(
      'unsupported'
    );
    expect(
      await pendingKind({ format: 'webp', range: 'sdr', gamut: 'srgb', depth: '10', w: '192' })
    ).toBe('unsupported');
    expect(await pendingKind({ format: 'webp', range: 'hdr', gamut: 'srgb', w: '192' })).toBe(
      'unsupported'
    );
  });

  it('returns unsupported immediately for a pending, failed, or uninspectable gain-map JPEG on non-gain-map SDR requests', async () => {
    const deliverWithStatus = async (
      status: 'pending' | 'failed' | 'uninspectable',
      query: Record<string, unknown>
    ) => {
      const state: SourceState = {
        ...stateWith('p3'),
        inspections: { photo: { status, facts: null } },
      };
      const runtime = ManagedRuntime.make(
        sourcesLayer({ revision: 'revision-1', types: initialSourcePolicies }).pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.succeed(SourceStore, controlledSources(state).port),
              Layer.succeed(SourceBytes, {
                put: () => Effect.die('unused'),
                readCandidate: () => Effect.die('unused'),
                prepare: () => Effect.die('unused'),
                read: () => Effect.die('unused'),
              }),
              Layer.succeed(MandatoryInspection, { inspect: () => Effect.die('unused') }),
              unusedMaterializedBytesLayer,
              unusedPictureCropLayer,
              Layer.succeed(
                RenditionProcessor,
                controlledRenditionProcessor({ support: processingSupport(false) })
              )
            )
          )
        )
      );
      try {
        const parsed = normalizeRenditionRequest(query);
        if (parsed.kind !== 'valid') throw new Error(parsed.reason);
        return (
          await runtime.runPromise(
            Sources.use((sources) => sources.deliver('asset_1', parsed.request, { bytes: false }))
          )
        ).kind;
      } finally {
        await runtime.dispose();
      }
    };

    for (const status of ['pending', 'failed', 'uninspectable'] as const) {
      for (const query of [
        { w: '192', range: 'sdr', gamut: 'srgb' },
        { w: '192', format: 'jpg', range: 'sdr', gamut: 'srgb' },
        { w: '192', format: 'png', range: 'sdr', gamut: 'srgb' },
        { w: '192', format: 'avif', range: 'sdr', gamut: 'srgb' },
        { w: '192', format: 'webp', range: 'sdr', gamut: 'p3' },
      ]) {
        expect(await deliverWithStatus(status, query)).toBe('unsupported');
      }
    }
    expect(
      await deliverWithStatus('failed', { w: '192', format: 'webp', range: 'sdr', gamut: 'srgb' })
    ).toBe('inspection-failed');
    expect(
      await deliverWithStatus('uninspectable', {
        w: '192',
        format: 'webp',
        range: 'sdr',
        gamut: 'srgb',
      })
    ).toBe('source-uninspectable');

    const nonGainMapRequest = normalizeRenditionRequest({
      w: '192',
      format: 'jpg',
      range: 'sdr',
      gamut: 'srgb',
    });
    if (nonGainMapRequest.kind !== 'valid') throw new Error(nonGainMapRequest.reason);
    for (const status of ['failed', 'uninspectable'] as const) {
      const decision = decideMaterialization(
        {
          ...stateWith('p3'),
          inspections: { photo: { status, facts: null } },
        },
        nonGainMapRequest.request,
        initialRenditionLimits,
        processingSupport(false),
        Date.now()
      );
      expect(decision).toEqual({ kind: 'inapplicable', reason: 'no-qualified-path' });
    }
  });
});
