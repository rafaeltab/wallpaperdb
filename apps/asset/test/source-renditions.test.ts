import { Deferred, Effect, Exit, Fiber, Layer, ManagedRuntime } from 'effect';
import { describe, expect, it } from 'vitest';
import {
  MandatoryInspection,
  RenditionProcessor,
  SourceBytes,
  SourceFailure,
  SourceStore,
  Sources,
  defaultRenditionQualification,
  initialSourcePolicies,
  normalizeRenditionRequest,
  sourcesLayer,
  type AcceptedSource,
  type RenditionLimits,
  type RenditionProcessingJob,
  type RenditionProcessingResult,
  type RenditionQualification,
  type RenditionRead,
  type SourceFacts,
  type SourceInspection,
  type SourceState,
  type SupplementaryFacts,
} from '../src/capabilities/sources/index.js';
import { controlledSources } from './fixtures/controlled-sources.js';
import { capabilityTests } from './helpers/tags.js';

const owner = { namespace: 'clerk', subject: 'owner' };
const normalizedDefault = normalizeRenditionRequest({});
if (normalizedDefault.kind !== 'valid') throw new Error('Expected default request');
const defaultRequest = normalizedDefault.request;
function source(sourceId: string, facts: Partial<SourceFacts> = {}): AcceptedSource {
  return {
    sourceId,
    layout: 'asset-layout-1',
    facts: {
      model: 'sdr-webp',
      mimeType: 'image/webp',
      width: 512,
      height: 512,
      byteLength: 3,
      digest: sourceId.padEnd(64, '0'),
      hasAlpha: false,
      ...facts,
    },
  };
}
function asset(
  sources: AcceptedSource[],
  defaultSourceId: string | null = sources[0]?.sourceId ?? null,
  inspections?: Readonly<Record<string, SourceInspection>>
) {
  return {
    asset: { id: 'asset_1', applicationId: 'user', assetType: 'picture', owner },
    sourceSetRevision: '3',
    deliveryRevision: '7',
    defaultSourceId,
    initialAnalysisSourceId: defaultSourceId,
    sources,
    candidates: [],
    nonterminalCandidateCount: 0,
    ...(inspections ? { inspections } : {}),
  } satisfies SourceState;
}
function harness(
  initial: SourceState,
  options: {
    readonly failRead?: boolean;
    readonly readLifetimeMs?: number;
    readonly assetId?: string;
    readonly renditionLimits?: Partial<RenditionLimits>;
    readonly qualification?: RenditionQualification;
    readonly resize?: (
      job: RenditionProcessingJob
    ) => Effect.Effect<RenditionProcessingResult, SourceFailure>;
  } = {}
) {
  const reads: string[] = [];
  const resizeJobs: RenditionProcessingJob[] = [];
  const resizeClosed: string[] = [];
  const protections = new Set<string>();
  const stateWrites: unknown[] = [];
  const store = controlledSources(initial, undefined, (change) =>
    Effect.sync(() => {
      if (change.readProtection) protections.add(change.readProtection.readId);
      if (change.state) stateWrites.push(change.state);
    })
  );
  const closed: string[] = [];
  const runtime = ManagedRuntime.make(
    sourcesLayer({
      revision: 'revision-1',
      types: initialSourcePolicies,
      ...(options.readLifetimeMs !== undefined ? { readLifetimeMs: options.readLifetimeMs } : {}),
      ...(options.renditionLimits ? { renditionLimits: options.renditionLimits } : {}),
    }).pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.succeed(SourceStore, {
            ...store.port,
            releaseRead: (id) =>
              Effect.sync(() => {
                protections.delete(id);
              }),
          }),
          Layer.succeed(SourceBytes, {
            put: () => Effect.die('unused'),
            prepare: () => Effect.die('unused'),
            read: (sourceId) =>
              options.failRead
                ? Effect.fail(new SourceFailure({ operation: 'read', cause: 'offline' }))
                : Effect.sync(() => {
                    reads.push(sourceId);
                    let finish!: () => void;
                    const done = new Promise<void>((resolve) => {
                      finish = resolve;
                    });
                    return {
                      bytes: (async function* () {
                        yield new TextEncoder().encode(sourceId);
                      })(),
                      closed: Effect.promise(() => done),
                      close: () =>
                        Effect.sync(() => {
                          closed.push(sourceId);
                          finish();
                        }),
                    };
                  }),
          }),
          Layer.succeed(MandatoryInspection, { inspect: () => Effect.die('unused') }),
          Layer.succeed(RenditionProcessor, {
            qualification: options.qualification ?? defaultRenditionQualification,
            process: (job) => {
              resizeJobs.push(job);
              if (options.resize) return options.resize(job);
              const payload = new TextEncoder().encode(
                `resized:${job.sourceId}:${job.width}x${job.height}`
              );
              const digest = `${job.width}x${job.height}`.padEnd(64, 'a');
              return Effect.succeed({
                kind: 'processed',
                facts: {
                  width: job.width,
                  height: job.height,
                  format: job.format,
                  mimeType: job.mimeType,
                  byteLength: payload.byteLength,
                  digest,
                  motion: job.motion,
                  range: job.range,
                  gamut: job.gamut,
                  depth: job.depth,
                  alpha: job.alpha,
                  orientation: 1,
                },
                bytes: (async function* () {
                  yield payload;
                })(),
                closed: Effect.void,
                close: () =>
                  Effect.sync(() => {
                    resizeClosed.push(`${job.sourceId}:${job.width}x${job.height}`);
                  }),
              });
            },
          })
        )
      )
    )
  );
  const deliver = async (query: Record<string, unknown>, read: RenditionRead) => {
    const parsed = normalizeRenditionRequest(query);
    if (parsed.kind !== 'valid') throw new Error(parsed.reason);
    return runtime.runPromise(
      Sources.use((sources) => sources.deliver(options.assetId ?? 'asset_1', parsed.request, read))
    );
  };
  /** The typed failure, so a defect or another error cannot satisfy a failure assertion. */
  const failure = (read: RenditionRead) =>
    runtime.runPromise(
      Sources.use((sources) =>
        sources.deliver(options.assetId ?? 'asset_1', defaultRequest, read)
      ).pipe(Effect.flip)
    );
  return {
    deliver,
    failure,
    reads,
    closed,
    resizeJobs,
    resizeClosed,
    protections,
    stateWrites,
    runtime,
  };
}

async function selected(
  sources: AcceptedSource[],
  query: Record<string, unknown>,
  defaultSourceId?: string,
  inspections: Readonly<Record<string, SourceInspection>> = Object.fromEntries(
    sources.map((s) => [s.sourceId, { status: 'inspected', facts: null }])
  )
) {
  const { deliver, runtime } = harness(asset(sources, defaultSourceId, inspections));
  try {
    const outcome = await deliver(query, { bytes: false });
    return outcome.kind === 'rendition' ? outcome.rendition.sourceId : outcome.kind;
  } finally {
    await runtime.dispose();
  }
}

describe('Sources.deliver', capabilityTests, () => {
  it('streams the Default Source exactly and releases its read protection on close', async () => {
    const { deliver, reads, closed, protections, runtime } = harness(asset([source('default')]));
    try {
      const outcome = await deliver({}, { bytes: true });
      if (outcome.kind !== 'rendition' || !outcome.body) throw new Error('Expected bytes');
      expect(outcome.rendition).toEqual({
        sourceId: 'default',
        mimeType: 'image/webp',
        extension: 'webp',
        byteLength: 3,
        validator: `7.default.${'default'.padEnd(64, '0')}`,
      });
      const chunks: Uint8Array[] = [];
      for await (const chunk of outcome.body.bytes) chunks.push(chunk);
      expect(new TextDecoder().decode(chunks[0])).toBe('default');
      expect(reads).toEqual(['default']);
      expect(protections.size).toBe(1);
      await runtime.runPromise(outcome.body.close());
      expect(closed).toEqual(['default']);
      expect(protections.size).toBe(0);
    } finally {
      await runtime.dispose();
    }
  });

  it('reads public delivery state without writing it back', async () => {
    const { deliver, protections, stateWrites, runtime } = harness(asset([source('default')]));
    try {
      const first = await deliver({}, { bytes: false });
      if (first.kind !== 'rendition' || !first.rendition.validator)
        throw new Error('Expected rendition');
      await deliver({}, { bytes: true, knownValidators: [first.rendition.validator] });
      const streamed = await deliver({}, { bytes: true });
      expect(protections.size).toBe(1);
      if (streamed.kind === 'rendition')
        await runtime.runPromise(streamed.body?.close() ?? Effect.void);
      expect(stateWrites).toEqual([]);
    } finally {
      await runtime.dispose();
    }
  });

  it('describes a Rendition without opening bytes or reserving reads', async () => {
    const { deliver, reads, protections, runtime } = harness(asset([source('default')]));
    try {
      const outcome = await deliver({}, { bytes: false });
      expect(outcome).toEqual({ kind: 'rendition', rendition: expect.any(Object) });
      expect(reads).toEqual([]);
      expect(protections.size).toBe(0);
    } finally {
      await runtime.dispose();
    }
  });

  it('answers a current validator as not modified and a stale validator with new bytes', async () => {
    const { deliver, reads, runtime } = harness(asset([source('default')]));
    try {
      const first = await deliver({}, { bytes: false });
      if (first.kind !== 'rendition' || !first.rendition.validator)
        throw new Error('Expected rendition');
      const etag = first.rendition.validator;
      expect(await deliver({}, { bytes: true, knownValidators: ['other', etag] })).toEqual({
        kind: 'not-modified',
        rendition: first.rendition,
      });
      expect(await deliver({}, { bytes: true, knownValidators: 'any' })).toMatchObject({
        kind: 'not-modified',
      });
      expect(reads).toEqual([]);
      const stale = await deliver({}, { bytes: true, knownValidators: ['stale'] });
      expect(stale.kind).toBe('rendition');
      expect(reads).toEqual(['default']);
      if (stale.kind === 'rendition') await runtime.runPromise(stale.body?.close() ?? Effect.void);
    } finally {
      await runtime.dispose();
    }
  });

  it('identifies validators by delivery revision, selected Source and byte digest', async () => {
    const etag = async (state: SourceState, query: Record<string, unknown> = {}) => {
      const { deliver, runtime } = harness(state);
      try {
        const outcome = await deliver(query, { bytes: false });
        if (outcome.kind !== 'rendition') throw new Error('Expected rendition');
        return outcome.rendition.validator;
      } finally {
        await runtime.dispose();
      }
    };
    const base = asset([source('a'), source('b', { width: 256, height: 256 })]);
    const original = await etag(base);
    expect(await etag(base)).toBe(original);
    expect(await etag({ ...base, deliveryRevision: '8' })).not.toBe(original);
    expect(await etag(base, { w: '256', gamut: 'inherit' })).not.toBe(original);
    expect(
      await etag(asset([source('a', { digest: 'f'.repeat(64) }), source('b', { width: 256 })]))
    ).not.toBe(original);
  });

  it.each([
    ['a deleted Asset', null],
    ['an empty Asset', asset([], null)],
  ])('reports %s unavailable before evaluating validators', async (_name, state) => {
    const { deliver, reads, runtime } = harness(state ?? asset([source('default')]), {
      ...(state === null ? { assetId: 'deleted' } : {}),
    });
    try {
      expect(await deliver({}, { bytes: true, knownValidators: 'any' })).toEqual({
        kind: 'unavailable',
      });
      expect(reads).toEqual([]);
    } finally {
      await runtime.dispose();
    }
  });

  it('fails temporarily when storage cannot open the selected bytes', async () => {
    const { failure, protections, runtime } = harness(asset([source('default')]), {
      failRead: true,
    });
    try {
      expect(await failure({ bytes: true })).toMatchObject({
        _tag: 'SourceFailure',
        operation: 'read',
      });
      expect(protections.size).toBe(0);
    } finally {
      await runtime.dispose();
    }
  });

  it('fails temporarily without opening bytes once the read reservation expired', async () => {
    const { failure, reads, protections, runtime } = harness(asset([source('default')]), {
      readLifetimeMs: 0,
    });
    try {
      expect(await failure({ bytes: true })).toMatchObject({
        _tag: 'SourceFailure',
        operation: 'deliver',
        cause: 'read-expired',
      });
      expect(reads).toEqual([]);
      expect(protections.size).toBe(0);
    } finally {
      await runtime.dispose();
    }
  });

  describe('exact Source selection', () => {
    const large = source('large', {
      width: 1024,
      height: 1024,
      mimeType: 'image/png',
      model: 'sdr-png',
    });
    const small = source('small', { width: 256, height: 256 });
    const animated = source('animated', {
      model: 'animated-sdr-webp',
      animation: { frames: 2, loop: 0, delaysMs: [100, 100] },
    });

    it.each([
      ['the Default for inherited dimensions', [source('default'), large], {}, 'default'],
      [
        'the largest eligible Source when the Default is ineligible',
        [large, small, source('mid', { width: 300, height: 300 })],
        { format: 'webp', gamut: 'inherit' },
        'mid',
      ],
      [
        'a Source matching an explicit width',
        [source('default'), small],
        { w: '256', gamut: 'inherit' },
        'small',
      ],
      [
        'a Source matching explicit dimensions',
        [source('default'), small],
        { w: '256', h: '256', fit: 'cover', gamut: 'inherit' },
        'small',
      ],
      [
        'unused contain padding',
        [source('default')],
        { width: '512', height: '512', fit: 'contain', padding: 'rgb(255,0,0)' },
        'default',
      ],
      [
        'preserved dimensions from the Default',
        [large, small],
        { w: 'preserve', h: 'preserve' },
        'large',
      ],
      ['a preserved axis with an inherited axis', [large, small], { w: 'preserve' }, 'large'],
      [
        'an explicit format',
        [source('default'), large],
        { format: 'png', gamut: 'inherit' },
        'large',
      ],
      ['an explicit SDR range', [source('default')], { range: 'sdr' }, 'default'],
      ['a static Source for static motion', [source('default')], { motion: 'static' }, 'default'],
      [
        'an animated Source for animated motion',
        [source('default'), animated],
        { motion: 'animated', gamut: 'inherit' },
        'animated',
      ],
      [
        'an opaque Source for an opaque background',
        [source('default')],
        { transparency: '#ffffff' },
        'default',
      ],
      [
        'coerced transparency',
        [source('default', { hasAlpha: true })],
        { transparency: 'coerce' },
        'default',
      ],
      [
        'explicit depth preservation of the Default',
        [source('default')],
        { depth: 'preserve' },
        'default',
      ],
      [
        'inherited characteristics from a non-Default',
        [source('default'), small],
        {
          w: '256',
          gamut: 'inherit',
          depth: 'inherit',
          transparency: 'inherit',
          motion: 'inherit',
          range: 'inherit',
        },
        'small',
      ],
      [
        'the smallest of several matching Sources',
        [
          source('default', { width: 512, height: 500 }),
          source('a', { width: 256, height: 252 }),
          source('b', { width: 256, height: 250 }),
        ],
        { w: '256', gamut: 'inherit' },
        'b',
      ],
      [
        'the stable identity among equally small Sources',
        [
          source('default'),
          source('z', { width: 256, height: 256 }),
          source('y', { width: 256, height: 256 }),
        ],
        { w: '256', gamut: 'inherit' },
        'y',
      ],
      [
        'the Default among equally small Sources',
        [source('z', { width: 256, height: 256 }), source('a', { width: 256, height: 256 })],
        { w: '256', gamut: 'inherit' },
        'z',
      ],
      [
        'the stable identity among equally large inherited Sources',
        [large, source('q', { width: 300, height: 300 }), source('p', { width: 300, height: 300 })],
        { format: 'webp', gamut: 'inherit' },
        'p',
      ],
    ])('selects %s', async (_name, sources, query, expected) => {
      expect(await selected(sources, query)).toBe(expected);
    });

    it('enforces inspected alpha levels under transparency=preserve on non-Default Sources', async () => {
      const def = source('default', { width: 128, height: 128, hasAlpha: true });
      const other = source('alpha', { width: 256, height: 256, hasAlpha: true });
      const withAlpha = (alpha: 'opaque' | 'binary' | 'fractional'): SourceInspection => ({
        status: 'inspected',
        facts: { range: 'sdr', gamut: 'srgb', depth: { kind: 'single', bits: 8 }, alpha },
      });
      // Fractional Default requires fractional alpha; binary alpha is rejected.
      expect(
        await selected([def, other], { w: '256', gamut: 'inherit' }, 'default', {
          default: withAlpha('fractional'),
          alpha: withAlpha('fractional'),
        })
      ).toBe('alpha');
      expect(
        await selected([def, other], { w: '256', gamut: 'inherit' }, 'default', {
          default: withAlpha('fractional'),
          alpha: withAlpha('binary'),
        })
      ).toBe('unsupported');
      // Binary Default accepts binary or fractional alpha, rejects opaque.
      expect(
        await selected([def, other], { w: '256', gamut: 'inherit' }, 'default', {
          default: withAlpha('binary'),
          alpha: withAlpha('fractional'),
        })
      ).toBe('alpha');
      expect(
        await selected([def, other], { w: '256', gamut: 'inherit' }, 'default', {
          default: withAlpha('binary'),
          alpha: withAlpha('opaque'),
        })
      ).toBe('unsupported');
      // Pending Default with hasAlpha: true never falls back to header hasAlpha equality.
      expect(
        await selected([def, other], { w: '256', gamut: 'inherit' }, 'default', {
          default: { status: 'pending', retryAt: Date.now() + 2000, facts: null },
          alpha: withAlpha('opaque'),
        })
      ).toBe('metadata-pending');
    });

    it.each([
      ['a different size', [source('default')], { w: '256' }],
      ['enlargement', [source('default')], { w: '1024', h: '1024' }],
      ['a different explicit height', [source('default')], { w: '512', h: '511' }],
      ['a different format', [source('default')], { format: 'jpg' }],
      [
        'a non-Default format change under preservation',
        [source('default'), large],
        { w: '1024', gamut: 'inherit' },
      ],
      ['HDR range', [source('default')], { range: 'hdr' }],
      [
        'an unknown range under preservation',
        [
          source('default', { model: 'unknown' }),
          source('b', { width: 256, height: 256, model: 'unknown' }),
        ],
        { w: '256', gamut: 'inherit' },
      ],
      ['an unproven explicit gamut', [source('default')], { gamut: 'srgb' }],
      ['an unproven explicit depth', [source('default')], { depth: '8' }],
      ['unproven gamut preservation by another Source', [source('default'), small], { w: '256' }],
      [
        'unproven depth preservation by another Source',
        [source('default'), small],
        { w: '256', gamut: 'inherit', depth: 'preserve' },
      ],
      ['static output from animation', [animated], { motion: 'static' }],
      ['animated output from a still', [source('default')], { motion: 'animated' }],
      [
        'motion preservation by a still',
        [animated, small],
        { w: '256', gamut: 'inherit', depth: 'inherit' },
      ],
      ['flattening alpha', [source('default', { hasAlpha: true })], { transparency: '#ffffff' }],
      [
        'an unknown alpha fact',
        [source('default', { hasAlpha: undefined })],
        { transparency: '#ffffff' },
      ],
      [
        'an opaque background for JPEG',
        [source('default', { mimeType: 'image/jpeg', model: 'sdr-jpeg' })],
        { transparency: '#ffffff' },
      ],
      [
        'alpha preservation by an opaque Source',
        [source('default', { hasAlpha: true }), small],
        { w: '256', gamut: 'inherit' },
      ],
      [
        'transparent padding for JPEG',
        [source('default', { mimeType: 'image/jpeg', model: 'sdr-jpeg' })],
        { fit: 'contain', padding: 'transparent' },
      ],
      ['an unrecognized encoding', [source('default', { mimeType: 'image/tiff' })], {}],
    ])('rejects %s as unsupported', async (_name, sources, query) => {
      expect(await selected(sources, query)).toBe('unsupported');
    });
  });

  describe('proportional SDR resizes', () => {
    const sdr8: SupplementaryFacts = {
      range: 'sdr',
      gamut: 'srgb',
      depth: { kind: 'single', bits: 8 },
      alpha: 'opaque',
    };
    const inspected = (facts: SupplementaryFacts = sdr8): SourceInspection => ({
      status: 'inspected',
      facts,
    });
    const jpeg = (
      sourceId: string,
      width: number,
      height: number,
      extra: Partial<SourceFacts> = {}
    ) =>
      source(sourceId, {
        model: 'sdr-jpeg',
        mimeType: 'image/jpeg',
        width,
        height,
        hasAlpha: false,
        ...extra,
      });

    it.each([
      // Spec #250 required examples + complete 9-cell numeric / preserve / inherit matrix
      [
        '3840x2158 width-only 1920 -> 1920x1079',
        [jpeg('d', 3840, 2158)],
        { w: '1920' },
        1920,
        1079,
      ],
      [
        '3840x2158 explicit 1920x1080 accepts 1-px target correction',
        [jpeg('d', 3840, 2158)],
        { w: '1920', h: '1080' },
        1920,
        1080,
      ],
      [
        '3840x2161 explicit 1920x1080 accepts 1-px horizontal correction',
        [jpeg('d', 3840, 2161)],
        { w: '1920', h: '1080' },
        1920,
        1080,
      ],
      [
        'half-up proportional rounding on exact .5 (3840x2159 at w=1920 -> 1080)',
        [jpeg('d', 3840, 2159)],
        { w: '1920' },
        1920,
        1080,
      ],
      [
        'height-only inherit derives width half-up (2159x3840 at h=1920 -> 1080x1920)',
        [jpeg('d', 2159, 3840)],
        { h: '1920' },
        1080,
        1920,
      ],
      [
        'half-up boundary 0.5 yields 1px rather than 0 (3840x1920 at w=1 -> 1x1)',
        [jpeg('d', 3840, 1920)],
        { w: '1' },
        1,
        1,
      ],
      [
        'preserve width + inherit height against a larger non-Default Source',
        [
          source('d', { width: 1920, height: 1080, mimeType: 'image/png', model: 'sdr-png' }),
          jpeg('big', 3840, 2158),
        ],
        { w: 'preserve', format: 'jpg', gamut: 'inherit' },
        1920,
        1079,
      ],
      [
        'inherit width + preserve height resizes larger Source when Default is ineligible',
        [
          source('d', { width: 1920, height: 1080, mimeType: 'image/png', model: 'sdr-png' }),
          jpeg('big', 3840, 2158),
        ],
        { h: 'preserve', format: 'jpg' },
        1922,
        1080,
      ],
      [
        'preserve width + preserve height resizes larger Source when Default format differs',
        [
          source('d', { width: 1920, height: 1080, mimeType: 'image/png', model: 'sdr-png' }),
          jpeg('big', 3840, 2160),
        ],
        { w: 'preserve', h: 'preserve', format: 'jpg' },
        1920,
        1080,
      ],
      [
        'numeric width + preserve height within 1-px correction',
        [
          source('d', { width: 1920, height: 1080, mimeType: 'image/png', model: 'sdr-png' }),
          jpeg('big', 3840, 2158),
        ],
        { w: '1920', h: 'preserve', format: 'jpg' },
        1920,
        1080,
      ],
      [
        'preserve width + numeric height within 1-px correction',
        [
          source('d', { width: 1920, height: 1079, mimeType: 'image/png', model: 'sdr-png' }),
          jpeg('big', 3840, 2158),
        ],
        { w: 'preserve', h: '1080', format: 'jpg' },
        1920,
        1080,
      ],
    ])('resolves %s', async (_name, sources, query, expectedWidth, expectedHeight) => {
      const inspections = Object.fromEntries(sources.map((s) => [s.sourceId, inspected()]));
      const h = harness(asset(sources, sources[0]?.sourceId ?? null, inspections));
      try {
        const outcome = await h.deliver(query, { bytes: true });
        if (outcome.kind !== 'rendition')
          throw new Error(`Expected rendition, got ${outcome.kind}`);
        expect(h.resizeJobs).toHaveLength(1);
        expect(h.resizeJobs[0]).toMatchObject({ width: expectedWidth, height: expectedHeight });
        expect(outcome.rendition.facts).toMatchObject({
          width: expectedWidth,
          height: expectedHeight,
        });
        await h.runtime.runPromise(outcome.body?.close() ?? Effect.void);
        expect(h.protections.size).toBe(0);
      } finally {
        await h.runtime.dispose();
      }
    });

    it.each([
      [
        'target two pixels beyond proportional result',
        [jpeg('d', 3840, 2158)],
        { w: '1920', h: '1081' },
      ],
      ['3:2 Source with omitted-fit 1920x1080', [jpeg('d', 3000, 2000)], { w: '1920', h: '1080' }],
      [
        '1920x1079 Source rejecting 1920x1080 (snapping cannot enlarge)',
        [jpeg('d', 1920, 1079)],
        { w: '1920', h: '1080' },
      ],
      ['upscaling width-only', [jpeg('d', 1920, 1080)], { w: '1921' }],
      ['upscaling height-only', [jpeg('d', 1920, 1080)], { h: '1081' }],
      [
        'derived zero height on single axis (3840x1919 at w=1)',
        [jpeg('d', 3840, 1919)],
        { w: '1' },
      ],
      [
        'derived zero height cannot be rescued by 1-px snapping (4000x1000 at 1x1)',
        [jpeg('d', 4000, 1000)],
        { w: '1', h: '1' },
      ],
      [
        'explicit fit on resize (deferred to #934)',
        [jpeg('d', 3840, 2160)],
        { w: '1920', h: '1080', fit: 'inside' },
      ],
      ['explicit fit on single-axis resize', [jpeg('d', 3840, 2160)], { w: '1920', fit: 'cover' }],
      [
        'cross-format resize (deferred to #935)',
        [jpeg('d', 3840, 2160)],
        { w: '1920', format: 'webp' },
      ],
      [
        'gamut conversion on resize (deferred to #935)',
        [jpeg('d', 3840, 2160)],
        { w: '1920', gamut: 'p3' },
      ],
      [
        'depth conversion on resize (deferred to #935)',
        [jpeg('d', 3840, 2160)],
        { w: '1920', depth: '16' },
      ],
      ['HDR range on SDR resize', [jpeg('d', 3840, 2160)], { w: '1920', range: 'hdr' }],
      [
        'animated WebP resize (deferred to #936)',
        [
          source('a', {
            width: 512,
            height: 512,
            model: 'animated-sdr-webp',
            animation: { frames: 2, loop: 0, delaysMs: [50, 50] },
          }),
        ],
        { w: '256' },
      ],
      [
        'opaque transparency color on JPEG resize',
        [jpeg('d', 3840, 2160)],
        { w: '1920', transparency: '#ffffff' },
      ],
      [
        'flattening alpha on transparent PNG resize (deferred to #935)',
        [
          source('d', {
            width: 1000,
            height: 1000,
            mimeType: 'image/png',
            model: 'sdr-png',
            hasAlpha: true,
          }),
        ],
        { w: '500', transparency: '#ffffff' },
      ],
    ])('rejects %s as unsupported', async (_name, sources, query) => {
      const inspections = Object.fromEntries(
        sources.map((s) => [
          s.sourceId,
          inspected({ ...sdr8, alpha: s.facts.hasAlpha ? 'fractional' : 'opaque' }),
        ])
      );
      const h = harness(asset(sources, sources[0]?.sourceId ?? null, inspections));
      try {
        expect(await h.deliver(query, { bytes: true })).toEqual({ kind: 'unsupported' });
        expect(h.resizeJobs).toEqual([]);
      } finally {
        await h.runtime.dispose();
      }
    });

    it('excludes transformations when any required supplementary fact is unknown (original-only)', async () => {
      for (const partial of [
        { ...sdr8, range: null },
        { ...sdr8, gamut: null },
        { ...sdr8, depth: null },
        { ...sdr8, alpha: null },
      ] satisfies SupplementaryFacts[]) {
        const h = harness(
          asset(
            [
              source('d', {
                width: 3840,
                height: 2160,
                mimeType: 'image/png',
                model: 'sdr-png',
                hasAlpha: true,
              }),
            ],
            'd',
            { d: inspected(partial) }
          )
        );
        try {
          expect(await h.deliver({ w: '1920' }, { bytes: true })).toEqual({ kind: 'unsupported' });
          // Explicit unknown range: null must not be coerced back to intake 'sdr'.
          if (partial.range === null)
            expect(await h.deliver({ range: 'sdr' }, { bytes: false })).toEqual({
              kind: 'unsupported',
            });
          // Exact no-op remains available even with unknown facts.
          const exact = await h.deliver({}, { bytes: false });
          expect(exact.kind).toBe('rendition');
        } finally {
          await h.runtime.dispose();
        }
      }
    });

    it('enforces operational processing dimension limits on resizes without limiting exact no-ops', async () => {
      const h = harness(asset([jpeg('d', 4000, 3000)], 'd', { d: inspected() }), {
        renditionLimits: { maxWidth: 2000, maxHeight: 2000, maxPixels: 3000000 },
      });
      try {
        expect(await h.deliver({}, { bytes: false })).toMatchObject({ kind: 'rendition' });
        expect(await h.deliver({ w: '3000' }, { bytes: true })).toEqual({ kind: 'unsupported' });
        expect(await h.deliver({ w: '2000' }, { bytes: true })).toMatchObject({
          kind: 'rendition',
        });
      } finally {
        await h.runtime.dispose();
      }
    });

    it('reports pending, uninspectable and failed inspection on affected requests while keeping exact no-ops and impossible requests honest', async () => {
      for (const [status, expected] of [
        ['pending', { kind: 'metadata-pending', retryAfterSeconds: expect.any(Number) }],
        ['uninspectable', { kind: 'source-uninspectable' }],
        ['failed', { kind: 'inspection-failed' }],
      ] as const) {
        const h = harness(asset([jpeg('d', 3840, 2160)], 'd', { d: { status, facts: null } }));
        try {
          expect(await h.deliver({ w: '1920' }, { bytes: true })).toEqual(expected);
          expect(await h.deliver({}, { bytes: false })).toMatchObject({ kind: 'rendition' });
          expect(await h.deliver({ w: '4000' }, { bytes: true })).toEqual({ kind: 'unsupported' });
        } finally {
          await h.runtime.dispose();
        }
      }
    });

    it('omits generated validator and byteLength on HEAD without invoking native processing', async () => {
      const h = harness(asset([jpeg('d', 3840, 2160)], 'd', { d: inspected() }));
      try {
        const head = await h.deliver({ w: '1920' }, { bytes: false });
        expect(head).toEqual({
          kind: 'rendition',
          rendition: {
            sourceId: 'd',
            mimeType: 'image/jpeg',
            extension: 'jpg',
          },
        });
        expect(h.resizeJobs).toEqual([]);
        expect(h.protections.size).toBe(0);
      } finally {
        await h.runtime.dispose();
      }
    });

    it('revalidates generated GET with actual byte validator and cleans up transient output on 304', async () => {
      const h = harness(asset([jpeg('d', 3840, 2160)], 'd', { d: inspected() }));
      try {
        const first = await h.deliver({ w: '1920' }, { bytes: true });
        if (first.kind !== 'rendition' || !first.body) throw new Error('Expected rendition');
        expect(first.rendition.validator).toBe(`7.d.1920x1080.${'1920x1080'.padEnd(64, 'a')}`);
        expect(first.rendition.facts).toMatchObject({ width: 1920, height: 1080, orientation: 1 });
        expect(h.protections.size).toBe(0);
        await h.runtime.runPromise(first.body.close());

        const notModified = await h.deliver(
          { w: '1920' },
          { bytes: true, knownValidators: [first.rendition.validator ?? ''] }
        );
        expect(notModified).toEqual({ kind: 'not-modified', rendition: first.rendition });
        expect(h.resizeClosed).toEqual(['d:1920x1080', 'd:1920x1080']);
      } finally {
        await h.runtime.dispose();
      }
    });

    it('maps output-limit-exceeded from the processor and releases read protection', async () => {
      const oversized = harness(asset([jpeg('d', 3840, 2160)], 'd', { d: inspected() }), {
        resize: () => Effect.succeed({ kind: 'output-limit-exceeded' }),
      });
      try {
        expect(await oversized.deliver({ w: '1920' }, { bytes: true })).toEqual({
          kind: 'output-limit-exceeded',
        });
        expect(oversized.protections.size).toBe(0);
      } finally {
        await oversized.runtime.dispose();
      }
    });

    it('preserves 16-bit PNG depth and P3 gamut and honors prior usable facts during reinspection', async () => {
      const png16 = source('p16', {
        width: 2000,
        height: 1000,
        mimeType: 'image/png',
        model: 'sdr-png',
        hasAlpha: true,
      });
      const p3Wide: SupplementaryFacts = {
        range: 'sdr',
        gamut: 'p3',
        depth: { kind: 'single', bits: 16 },
        alpha: 'fractional',
      };
      // Reinspection keeps prior usable facts until invalidated.
      const reinspecting = harness(
        asset([png16], 'p16', { p16: { status: 'pending', facts: p3Wide } })
      );
      try {
        const exact = await reinspecting.deliver({ gamut: 'p3', depth: '16' }, { bytes: false });
        expect(exact.kind).toBe('rendition');
        const resized = await reinspecting.deliver(
          { w: '1000', gamut: 'p3', depth: '16' },
          { bytes: true }
        );
        expect(resized.kind).toBe('rendition');
        if (resized.kind !== 'rendition') throw new Error('expected rendition');
        expect(resized.rendition.facts).toMatchObject({
          width: 1000,
          height: 500,
          gamut: 'p3',
          depth: { kind: 'single', bits: 16 },
          alpha: 'fractional',
          orientation: 1,
        });
        expect(reinspecting.resizeJobs[0]).toMatchObject({
          format: 'png',
          width: 1000,
          height: 500,
          depth: { kind: 'single', bits: 16 },
        });
      } finally {
        await reinspecting.runtime.dispose();
      }
    });

    it('blocks preserve requests on pending Default while allowing inherited/explicit requests on ready Sources', async () => {
      const readySecond = jpeg('ready', 3840, 2160);
      const pendingDefault = source('def', {
        width: 1920,
        height: 1080,
        model: 'unknown-model',
        mimeType: 'image/jpeg',
        hasAlpha: true,
      });
      const mixed = harness(
        asset([pendingDefault, readySecond], 'def', {
          def: { status: 'pending', retryAt: Date.now() + 4500, facts: null },
          ready: inspected(),
        })
      );
      try {
        for (const query of [
          { w: '2400' },
          { w: '2400', gamut: 'inherit', depth: 'preserve' },
          { w: '2400', gamut: 'inherit', depth: 'inherit', range: 'preserve' },
          { w: '2400', gamut: 'inherit', depth: 'inherit', range: 'sdr', transparency: 'preserve' },
        ]) {
          expect(await mixed.deliver(query, { bytes: true })).toEqual({
            kind: 'metadata-pending',
            retryAfterSeconds: expect.any(Number),
          });
        }
        expect(
          await mixed.deliver(
            {
              w: '2400',
              gamut: 'inherit',
              depth: 'inherit',
              range: 'sdr',
              transparency: 'inherit',
            },
            { bytes: true }
          )
        ).toMatchObject({ kind: 'rendition', rendition: { sourceId: 'ready' } });
      } finally {
        await mixed.runtime.dispose();
      }
    });

    it.each<
      [
        string,
        AcceptedSource[],
        Readonly<Record<string, SourceInspection>>,
        Record<string, unknown>,
        string,
      ]
    >([
      [
        'exact range=hdr against pending sdr-jpeg',
        [jpeg('def', 1920, 1080)],
        { def: { status: 'pending', retryAt: Date.now() + 4000, facts: null } },
        { range: 'hdr' },
        'unsupported',
      ],
      [
        'inspected srgb secondary for gamut=p3 under pending Default',
        [jpeg('def', 1920, 1080), jpeg('srgbOnly', 3840, 2160)],
        {
          def: { status: 'pending', retryAt: Date.now() + 4000, facts: null },
          srgbOnly: inspected(),
        },
        { w: '2400', gamut: 'p3' },
        'unsupported',
      ],
      [
        'inspected original-only secondary under pending Default',
        [jpeg('def', 1920, 1080), jpeg('orig', 3840, 2160)],
        {
          def: { status: 'pending', retryAt: Date.now() + 4000, facts: null },
          orig: inspected({ ...sdr8, gamut: null }),
        },
        { w: '2400' },
        'unsupported',
      ],
      [
        'inspected Default with gamut: null and pending secondary under gamut=preserve',
        [jpeg('def', 1920, 1080), jpeg('sec', 3840, 2160)],
        {
          def: inspected({ ...sdr8, gamut: null }),
          sec: { status: 'pending', retryAt: Date.now() + 4000, facts: null },
        },
        { w: '2400' },
        'unsupported',
      ],
      [
        'uninspectable Default and pending secondary under gamut=preserve',
        [jpeg('def', 1920, 1080), jpeg('sec', 3840, 2160)],
        {
          def: { status: 'uninspectable', facts: null },
          sec: { status: 'pending', retryAt: Date.now() + 4000, facts: null },
        },
        { w: '2400' },
        'source-uninspectable',
      ],
      [
        'inspected fractional Default and pending opaque-intake secondary under transparency=preserve',
        [
          source('def', {
            width: 1920,
            height: 1080,
            mimeType: 'image/png',
            model: 'sdr-png',
            hasAlpha: true,
          }),
          source('sec', {
            width: 3840,
            height: 2160,
            mimeType: 'image/png',
            model: 'sdr-png',
            hasAlpha: false,
          }),
        ],
        {
          def: inspected({ ...sdr8, alpha: 'fractional' }),
          sec: { status: 'pending', retryAt: Date.now() + 4000, facts: null },
        },
        { w: '2400' },
        'unsupported',
      ],
      [
        'pending opaque-intake Default and inspected fractional secondary under transparency=preserve',
        [
          jpeg('def', 1920, 1080),
          source('sec', {
            width: 3840,
            height: 2160,
            mimeType: 'image/png',
            model: 'sdr-png',
            hasAlpha: true,
          }),
        ],
        {
          def: { status: 'pending', retryAt: Date.now() + 4000, facts: null },
          sec: inspected({ ...sdr8, alpha: 'fractional' }),
        },
        { w: '1920', format: 'png' },
        'unsupported',
      ],
      [
        'inspected 16-bit PNG Default and pending JPEG secondary under depth=preserve',
        [
          source('def', {
            width: 1920,
            height: 1080,
            mimeType: 'image/png',
            model: 'sdr-png',
            hasAlpha: false,
          }),
          jpeg('sec', 3840, 2160),
        ],
        {
          def: inspected({ ...sdr8, depth: { kind: 'single', bits: 16 } }),
          sec: { status: 'pending', retryAt: Date.now() + 4000, facts: null },
        },
        { w: '2400', format: 'jpg', depth: 'preserve' },
        'unsupported',
      ],
      [
        'inspected 16-bit PNG Default and pending WebP secondary under depth=preserve',
        [
          source('def', {
            width: 1920,
            height: 1080,
            mimeType: 'image/png',
            model: 'sdr-png',
            hasAlpha: false,
          }),
          source('sec', {
            width: 3840,
            height: 2160,
            mimeType: 'image/webp',
            model: 'sdr-webp',
            hasAlpha: false,
          }),
        ],
        {
          def: inspected({ ...sdr8, depth: { kind: 'single', bits: 16 } }),
          sec: { status: 'pending', retryAt: Date.now() + 4000, facts: null },
        },
        { w: '2400', format: 'webp', depth: 'preserve' },
        'unsupported',
      ],
      [
        'inspected 10-bit PNG Default and pending PNG secondary resize under depth=preserve',
        [
          source('def', {
            width: 1920,
            height: 1080,
            mimeType: 'image/png',
            model: 'sdr-png',
            hasAlpha: false,
          }),
          source('sec', {
            width: 3840,
            height: 2160,
            mimeType: 'image/png',
            model: 'sdr-png',
            hasAlpha: false,
          }),
        ],
        {
          def: inspected({ ...sdr8, depth: { kind: 'single', bits: 10 } }),
          sec: { status: 'pending', retryAt: Date.now() + 4000, facts: null },
        },
        { w: '2400', depth: 'preserve' },
        'unsupported',
      ],
      [
        'inspected 16-bit PNG Default and pending PNG secondary resize under depth=preserve stays pending',
        [
          source('def', {
            width: 1920,
            height: 1080,
            mimeType: 'image/png',
            model: 'sdr-png',
            hasAlpha: false,
          }),
          source('sec', {
            width: 3840,
            height: 2160,
            mimeType: 'image/png',
            model: 'sdr-png',
            hasAlpha: false,
          }),
        ],
        {
          def: inspected({ ...sdr8, depth: { kind: 'single', bits: 16 } }),
          sec: { status: 'pending', retryAt: Date.now() + 4000, facts: null },
        },
        { w: '2400', depth: 'preserve' },
        'metadata-pending',
      ],
    ])(
      'handles multi-Source preserve combination: %s',
      async (_label, sources, inspections, query, expectedKind) => {
        const h = harness(asset(sources, sources[0]?.sourceId ?? null, inspections));
        try {
          expect(await h.deliver(query, { bytes: true })).toMatchObject({ kind: expectedKind });
        } finally {
          await h.runtime.dispose();
        }
      }
    );

    it('rejects inconsistent processing facts (geometry, gamut, range, depth, orientation, alpha) and closes staged output', async () => {
      const baseBadFacts = {
        width: 1920,
        height: 1080,
        format: 'png' as const,
        mimeType: 'image/png',
        byteLength: 4,
        digest: 'b'.repeat(64),
        motion: 'static' as const,
        range: 'sdr' as const,
        gamut: 'p3' as const,
        depth: { kind: 'single' as const, bits: 8 },
        alpha: 'fractional' as const,
        orientation: 1,
      };
      for (const override of [
        { width: 1921 },
        { gamut: 'srgb' as const },
        { range: null },
        { depth: { kind: 'single' as const, bits: 16 } },
        { orientation: 6 },
        { alpha: 'binary' as const },
        { alpha: 'opaque' as const },
      ]) {
        let closedBad = false;
        const badFacts = harness(
          asset(
            [
              source('d', {
                width: 3840,
                height: 2160,
                mimeType: 'image/png',
                model: 'sdr-png',
                hasAlpha: true,
              }),
            ],
            'd',
            {
              d: inspected({
                range: 'sdr',
                gamut: 'p3',
                depth: { kind: 'single', bits: 8 },
                alpha: 'fractional',
              }),
            }
          ),
          {
            resize: () =>
              Effect.succeed({
                kind: 'processed',
                facts: { ...baseBadFacts, ...override },
                bytes: (async function* () {
                  yield new Uint8Array([1, 2, 3, 4]);
                })(),
                closed: Effect.void,
                close: () =>
                  Effect.sync(() => {
                    closedBad = true;
                  }),
              }),
          }
        );
        try {
          const parsed = normalizeRenditionRequest({ w: '1920' });
          if (parsed.kind !== 'valid') throw new Error('Expected valid request');
          const err = await badFacts.runtime.runPromise(
            Sources.use((s) => s.deliver('asset_1', parsed.request, { bytes: true })).pipe(
              Effect.flip
            )
          );
          expect(err).toMatchObject({ _tag: 'SourceFailure', cause: 'invalid-processing-facts' });
          expect(closedBad).toBe(true);
          expect(badFacts.protections.size).toBe(0);
        } finally {
          await badFacts.runtime.dispose();
        }
      }
    });

    it('fails cleanly and releases read protection when read lifetime expires before resize', async () => {
      const expired = harness(asset([jpeg('d', 3840, 2160)], 'd', { d: inspected() }), {
        readLifetimeMs: 0,
      });
      try {
        const parsed = normalizeRenditionRequest({ w: '1920' });
        if (parsed.kind !== 'valid') throw new Error('Expected valid request');
        const err = await expired.runtime.runPromise(
          Sources.use((s) => s.deliver('asset_1', parsed.request, { bytes: true })).pipe(
            Effect.flip
          )
        );
        expect(err).toMatchObject({ _tag: 'SourceFailure', cause: 'read-expired' });
        expect(expired.resizeJobs).toEqual([]);
        expect(expired.protections.size).toBe(0);
      } finally {
        await expired.runtime.dispose();
      }
    });

    it('closes staged output without leaking if interrupted during deliverResize releaseRead', async () => {
      let releaseStarted!: () => void;
      const onReleaseStarted = new Promise<void>((resolve) => {
        releaseStarted = resolve;
      });
      let finishRelease!: () => void;
      const waitRelease = new Promise<void>((resolve) => {
        finishRelease = resolve;
      });
      let interruptedClosed = false;
      const baseStore = controlledSources(asset([jpeg('d', 3840, 2160)], 'd', { d: inspected() }));
      const interruptRuntime = ManagedRuntime.make(
        sourcesLayer({ revision: 'revision-1', types: initialSourcePolicies }).pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.succeed(SourceStore, {
                ...baseStore.port,
                releaseRead: (readId) =>
                  Effect.promise(async () => {
                    releaseStarted();
                    await waitRelease;
                  }).pipe(Effect.andThen(baseStore.port.releaseRead(readId))),
              }),
              Layer.succeed(SourceBytes, {
                put: () => Effect.die('unused'),
                prepare: () => Effect.die('unused'),
                read: () => Effect.die('unused'),
              }),
              Layer.succeed(MandatoryInspection, { inspect: () => Effect.die('unused') }),
              Layer.succeed(RenditionProcessor, {
                qualification: defaultRenditionQualification,
                process: (job) =>
                  Effect.succeed({
                    kind: 'processed',
                    facts: {
                      width: job.width,
                      height: job.height,
                      format: job.format,
                      mimeType: job.mimeType,
                      byteLength: 4,
                      digest: 'c'.repeat(64),
                      motion: job.motion,
                      range: job.range,
                      gamut: job.gamut,
                      depth: job.depth,
                      alpha: job.alpha,
                      orientation: 1,
                    },
                    bytes: (async function* () {
                      yield new Uint8Array([1, 2, 3, 4]);
                    })(),
                    closed: Effect.void,
                    close: () =>
                      Effect.sync(() => {
                        interruptedClosed = true;
                      }),
                  }),
              })
            )
          )
        )
      );
      try {
        const parsed = normalizeRenditionRequest({ w: '1920' });
        if (parsed.kind !== 'valid') throw new Error('Expected valid request');
        await interruptRuntime.runPromise(
          Effect.gen(function* () {
            const sources = yield* Sources;
            const fiber = yield* sources
              .deliver('asset_1', parsed.request, { bytes: true })
              .pipe(Effect.forkDetach);
            yield* Effect.promise(() => onReleaseStarted);
            const interruptDone = yield* Deferred.make<void>();
            const interrupter = yield* Fiber.interrupt(fiber).pipe(
              Effect.andThen(Deferred.succeed(interruptDone, undefined)),
              Effect.forkDetach
            );
            yield* Effect.yieldNow.pipe(Effect.repeat({ times: 10 }));
            finishRelease();
            yield* Deferred.await(interruptDone);
            yield* Fiber.join(interrupter);
            const exit = yield* Fiber.await(fiber);
            expect(Exit.isFailure(exit)).toBe(true);
          })
        );
        expect(interruptedClosed).toBe(true);
      } finally {
        finishRelease();
        await interruptRuntime.dispose();
      }
    });
  });
});
