import { Cause, Deferred, Effect, Exit, Fiber, Layer, ManagedRuntime } from 'effect';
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
  type QualifiedRenditionPath,
  type RenditionFormat,
  type RenditionLimits,
  type RenditionProcessingFacts,
  type RenditionProcessingJob,
  type RenditionProcessingResult,
  type RenditionQualification,
  type RenditionRead,
  type SourceFacts,
  type SourceInspection,
  type SourceState,
  type SupplementaryFacts,
} from '../src/capabilities/sources/index.js';
import {
  controlledRenditionProcessor,
  controlledSources,
  unusedMaterializedBytesLayer,
} from './fixtures/controlled-sources.js';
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
          unusedMaterializedBytesLayer,
          Layer.succeed(
            RenditionProcessor,
            controlledRenditionProcessor({
              ...(options.qualification ? { qualification: options.qualification } : {}),
              onJob: (job) => resizeJobs.push(job),
              ...(options.resize ? { onProcess: options.resize } : {}),
              onClose: (key) => resizeClosed.push(key),
            })
          )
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
        'd',
      ],
      [
        '3840x2158 explicit 1920x1080 accepts 1-px target correction',
        [jpeg('d', 3840, 2158)],
        { w: '1920', h: '1080' },
        1920,
        1080,
        'd',
      ],
      [
        '3840x2161 explicit 1920x1080 accepts 1-px horizontal correction',
        [jpeg('d', 3840, 2161)],
        { w: '1920', h: '1080' },
        1920,
        1080,
        'd',
      ],
      [
        'half-up proportional rounding on exact .5 (3840x2159 at w=1920 -> 1080)',
        [jpeg('d', 3840, 2159)],
        { w: '1920' },
        1920,
        1080,
        'd',
      ],
      [
        'height-only inherit derives width half-up (2159x3840 at h=1920 -> 1080x1920)',
        [jpeg('d', 2159, 3840)],
        { h: '1920' },
        1080,
        1920,
        'd',
      ],
      [
        'half-up boundary 0.5 yields 1px rather than 0 (3840x1920 at w=1 -> 1x1)',
        [jpeg('d', 3840, 1920)],
        { w: '1' },
        1,
        1,
        'd',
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
        'big',
        { d: { status: 'inspected', facts: { ...sdr8, depth: null } } },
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
        'big',
        { d: { status: 'inspected', facts: { ...sdr8, depth: null } } },
      ],
      [
        'preserve width + preserve height converts the same-size Default when its format differs',
        [
          source('d', { width: 1920, height: 1080, mimeType: 'image/png', model: 'sdr-png' }),
          jpeg('big', 3840, 2160),
        ],
        { w: 'preserve', h: 'preserve', format: 'jpg' },
        1920,
        1080,
        'd',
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
        'd',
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
        'big',
      ],
    ] as [
      string,
      AcceptedSource[],
      Record<string, string>,
      number,
      number,
      string,
      Record<string, SourceInspection>?,
    ][])(
      'resolves %s',
      async (_name, sources, query, expectedWidth, expectedHeight, expectedSourceId, overrides) => {
        const inspections = {
          ...Object.fromEntries(sources.map((s) => [s.sourceId, inspected()])),
          ...overrides,
        };
        const h = harness(asset(sources, sources[0]?.sourceId ?? null, inspections));
        try {
          const outcome = await h.deliver(query, { bytes: true });
          if (outcome.kind !== 'rendition')
            throw new Error(`Expected rendition, got ${outcome.kind}`);
          expect(outcome.rendition.sourceId).toBe(expectedSourceId);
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
      }
    );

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
        'widening sRGB to Rec. 2020 on resize',
        [jpeg('d', 3840, 2160)],
        { w: '1920', gamut: 'rec2020' },
      ],
      ['Display-P3 GIF output', [jpeg('d', 3840, 2160)], { w: '1920', format: 'gif', gamut: 'p3' }],
      [
        'a depth the JPEG encoder does not write',
        [jpeg('d', 3840, 2160)],
        { w: '1920', depth: '16' },
      ],
      [
        'a 10-bit depth no output encoder writes',
        [jpeg('d', 3840, 2160)],
        { w: '1920', format: 'avif', depth: '10' },
      ],
      ['HDR range on SDR resize', [jpeg('d', 3840, 2160)], { w: '1920', range: 'hdr' }],
      [
        'animated WebP resize with delays the WebP encoder rewrites',
        [
          source('a', {
            width: 512,
            height: 512,
            model: 'animated-sdr-webp',
            animation: { frames: 2, loop: 0, delaysMs: [10, 50] },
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
        'preserving fractional alpha in a JPEG',
        [
          source('d', {
            width: 1000,
            height: 1000,
            mimeType: 'image/png',
            model: 'sdr-png',
            hasAlpha: true,
          }),
        ],
        { w: '500', format: 'jpg' },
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

    it.each([
      ['width', { w: 'preserve' }],
      ['height', { h: 'preserve' }],
      ['both axes', { w: 'preserve', h: 'preserve' }],
    ])(
      'fails %s preserve when no eligible Source is adequate instead of substituting a smaller one',
      async (_name, axes) => {
        const translucentDefault = source('d', {
          width: 1920,
          height: 1080,
          mimeType: 'image/png',
          model: 'sdr-png',
          hasAlpha: true,
        });
        const inspections = {
          d: inspected({ ...sdr8, alpha: 'fractional' }),
          small: inspected(),
          big: inspected(),
        };
        const query = { ...axes, format: 'jpg', transparency: 'inherit' };
        const control = await selected(
          [translucentDefault, jpeg('small', 1280, 720), jpeg('big', 3840, 2160)],
          query,
          'd',
          inspections
        );
        expect(control).toBe('big');
        const h = harness(asset([translucentDefault, jpeg('small', 1280, 720)], 'd', inspections));
        try {
          expect(await h.deliver(query, { bytes: true })).toEqual({ kind: 'unsupported' });
          expect(h.resizeJobs).toEqual([]);
        } finally {
          await h.runtime.dispose();
        }
      }
    );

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

    it('serves generated bytes again for a validator from a previous delivery revision', async () => {
      const h = harness(asset([jpeg('d', 3840, 2160)], 'd', { d: inspected() }));
      try {
        const first = await h.deliver({ w: '1920' }, { bytes: true });
        if (first.kind !== 'rendition' || !first.body) throw new Error('Expected rendition');
        await h.runtime.runPromise(first.body.close());
        const [, ...representation] = (first.rendition.validator ?? '').split('.');
        const previous = ['previous-revision', ...representation].join('.');
        const again = await h.deliver({ w: '1920' }, { bytes: true, knownValidators: [previous] });
        if (again.kind !== 'rendition' || !again.body) throw new Error('Expected rendition');
        expect(again.rendition.validator).toBe(first.rendition.validator);
        await h.runtime.runPromise(again.body.close());
      } finally {
        await h.runtime.dispose();
      }
    });

    it('serves exact Source bytes larger than the generated output cap', async () => {
      const h = harness(asset([jpeg('d', 3840, 2160)], 'd', { d: inspected() }), {
        renditionLimits: { maxOutputBytes: 1 },
      });
      try {
        const outcome = await h.deliver({}, { bytes: true });
        if (outcome.kind !== 'rendition')
          throw new Error(`Expected rendition, got ${outcome.kind}`);
        expect(outcome.rendition.byteLength).toBeGreaterThan(1);
        expect(h.resizeJobs).toEqual([]);
        if (outcome.body) await h.runtime.runPromise(outcome.body.close());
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

    it.each([
      ['jpeg', '8', 'metadata-pending'],
      ['jpeg', '10', 'metadata-pending'],
      ['jpeg', '12', 'metadata-pending'],
      ['jpeg', '16', 'unsupported'],
      ['webp', '8', 'metadata-pending'],
      ['webp', '10', 'unsupported'],
      ['webp', '12', 'unsupported'],
      ['webp', '16', 'unsupported'],
      ['gif', '8', 'metadata-pending'],
      ['gif', '10', 'unsupported'],
      ['gif', '12', 'unsupported'],
      ['gif', '16', 'unsupported'],
      ['png', '8', 'metadata-pending'],
      ['png', '10', 'metadata-pending'],
      ['png', '12', 'metadata-pending'],
      ['png', '16', 'metadata-pending'],
      ['avif', '8', 'metadata-pending'],
      ['avif', '10', 'metadata-pending'],
      ['avif', '12', 'metadata-pending'],
      ['avif', '16', 'unsupported'],
    ])(
      'decides exact depth against a pending %s Default at depth=%s as %s',
      async (format, depth, expected) => {
        const mimeType = format === 'jpeg' ? 'image/jpeg' : `image/${format}`;
        const def = source('def', {
          width: 1920,
          height: 1080,
          mimeType,
          model: `sdr-${format}`,
        });
        expect(
          await selected([def], { depth }, 'def', {
            def: { status: 'pending', retryAt: Date.now() + 4000, facts: null },
          })
        ).toBe(expected);
      }
    );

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
        'rendition',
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
        'metadata-pending',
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
          expect(err).toMatchObject({
            _tag: 'SourceFailure',
            cause: 'invalid-processing-facts',
            persistent: true,
          });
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
              unusedMaterializedBytesLayer,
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

  describe('faithful multi-Source selection (#933)', () => {
    const sdr8: SupplementaryFacts = {
      range: 'sdr',
      gamut: 'srgb',
      depth: { kind: 'single', bits: 8 },
      alpha: 'opaque',
    };
    const gainMap8: SupplementaryFacts = {
      range: 'hdr',
      gamut: 'p3',
      depth: { kind: 'gain-map', baseBits: 8, mapBits: 8 },
      alpha: 'opaque',
    };
    const hdr10: SupplementaryFacts = {
      range: 'hdr',
      gamut: 'rec2020',
      depth: { kind: 'single', bits: 10 },
      alpha: 'opaque',
    };
    const inspected = (facts: SupplementaryFacts): SourceInspection => ({
      status: 'inspected',
      facts,
    });
    const formatByMime: Readonly<Record<string, RenditionFormat>> = {
      'image/jpeg': 'jpg',
      'image/png': 'png',
      'image/webp': 'webp',
      'image/avif': 'avif',
      'image/gif': 'gif',
    };
    const mimeByFormat: Readonly<Record<RenditionFormat, string>> = {
      jpg: 'image/jpeg',
      png: 'image/png',
      webp: 'image/webp',
      avif: 'image/avif',
      gif: 'image/gif',
    };

    /** Controlled qualification fixture exercising unavailable native conversion paths. */
    function controlledQualification(
      options: {
        readonly embeddedSdrBase?: boolean;
        readonly hdrToSdr?: boolean;
        readonly formatConvert?: boolean;
        readonly gamutConvert?: boolean;
        readonly depthConvert?: boolean;
        readonly hdrResize?: boolean;
        readonly backgroundComposite?: boolean;
      } = {}
    ): RenditionQualification {
      return {
        qualify: ({ source: candidate, supplementary, target }) => {
          const builtIn = defaultRenditionQualification.qualify({
            source: candidate,
            supplementary,
            target,
          });
          if (builtIn) return builtIn;
          if (target.fit !== undefined) return undefined;
          const sourceFormat = formatByMime[candidate.facts.mimeType];
          if (!sourceFormat) return undefined;
          const isAnim = (candidate.facts.animation?.frames ?? 1) > 1;
          if (target.motion !== (isAnim ? 'animated' : 'static')) return undefined;
          if (target.motion === 'animated' && !isAnim) return undefined;
          const formatChanged = target.format !== sourceFormat;
          if (formatChanged && !options.formatConvert) return undefined;
          const gamutChanged = target.gamut !== supplementary.gamut;
          if (gamutChanged && !options.gamutConvert) return undefined;

          const srcAlpha = candidate.facts.hasAlpha === false ? 'opaque' : supplementary.alpha;
          if (!srcAlpha) return undefined;
          let alpha = srcAlpha;
          if (target.transparency.kind === 'background') {
            if (srcAlpha !== 'opaque' && !options.backgroundComposite) return undefined;
            alpha = 'opaque';
          } else if (target.transparency.kind === 'coerce') {
            if (target.format === 'jpg') alpha = 'opaque';
            else if (target.format === 'gif' && alpha === 'fractional') alpha = 'binary';
          } else {
            if (target.format === 'jpg' && alpha !== 'opaque') return undefined;
            if (target.format === 'gif' && alpha === 'fractional') return undefined;
          }

          if (
            options.embeddedSdrBase &&
            target.range === 'sdr' &&
            supplementary.depth?.kind === 'gain-map'
          ) {
            const baseDepth = { kind: 'single' as const, bits: supplementary.depth.baseBits };
            const outputDepth = target.depth.kind === 'exact' ? target.depth.depth : baseDepth;
            if (
              outputDepth.kind !== 'single' ||
              (outputDepth.bits !== baseDepth.bits && !options.depthConvert)
            )
              return undefined;
            return {
              path: 'embedded-sdr-base',
              format: target.format,
              mimeType: mimeByFormat[target.format],
              motion: target.motion,
              range: 'sdr',
              gamut: target.gamut,
              depth: outputDepth,
              alpha,
              gamutOperation: 'keep',
              alphaOperation: { kind: 'keep' },
            } satisfies QualifiedRenditionPath;
          }

          if (
            options.hdrToSdr &&
            target.range === 'sdr' &&
            supplementary.range === 'hdr' &&
            supplementary.depth?.kind === 'single'
          ) {
            const outputDepth =
              target.depth.kind === 'exact'
                ? target.depth.depth
                : ({ kind: 'single', bits: 8 } as const);
            if (outputDepth.kind !== 'single') return undefined;
            return {
              path: 'hdr-to-sdr',
              format: target.format,
              mimeType: mimeByFormat[target.format],
              motion: target.motion,
              range: 'sdr',
              gamut: target.gamut,
              depth: outputDepth,
              alpha,
              gamutOperation: 'keep',
              alphaOperation: { kind: 'keep' },
            } satisfies QualifiedRenditionPath;
          }

          if (options.hdrResize && target.range === 'hdr' && supplementary.range === 'hdr') {
            if (!supplementary.depth) return undefined;
            const outputDepth =
              target.depth.kind === 'exact' ? target.depth.depth : supplementary.depth;
            return {
              path: 'convert',
              format: target.format,
              mimeType: mimeByFormat[target.format],
              motion: target.motion,
              range: 'hdr',
              gamut: target.gamut,
              depth: outputDepth,
              alpha,
              gamutOperation: 'keep',
              alphaOperation: { kind: 'keep' },
            } satisfies QualifiedRenditionPath;
          }

          if (
            target.range === 'sdr' &&
            supplementary.range === 'sdr' &&
            supplementary.depth?.kind === 'single'
          ) {
            const outputDepth =
              target.depth.kind === 'exact' ? target.depth.depth : supplementary.depth;
            if (outputDepth.kind !== 'single') return undefined;
            if (outputDepth.bits !== supplementary.depth.bits && !options.depthConvert)
              return undefined;
            const alphaChanged = alpha !== srcAlpha;
            if (
              !formatChanged &&
              !gamutChanged &&
              outputDepth.bits === supplementary.depth.bits &&
              !alphaChanged
            )
              return undefined;
            return {
              path: 'convert',
              format: target.format,
              mimeType: mimeByFormat[target.format],
              motion: target.motion,
              range: 'sdr',
              gamut: target.gamut,
              depth: outputDepth,
              alpha,
              gamutOperation: 'keep',
              alphaOperation: { kind: 'keep' },
            } satisfies QualifiedRenditionPath;
          }
          return undefined;
        },
        mayQualify: ({ request, target }) => {
          if (request.fit !== undefined && !target.exact) return false;
          return Boolean(
            options.embeddedSdrBase ||
              options.hdrToSdr ||
              options.formatConvert ||
              options.gamutConvert ||
              options.depthConvert ||
              options.hdrResize ||
              options.backgroundComposite
          );
        },
        outputs: defaultRenditionQualification.outputs,
      };
    }

    const jpg = (id: string, width: number, height: number, model = 'sdr-jpeg') =>
      source(id, { model, mimeType: 'image/jpeg', width, height, hasAlpha: false });
    const png = (id: string, width: number, height: number, hasAlpha = false) =>
      source(id, { model: 'sdr-png', mimeType: 'image/png', width, height, hasAlpha });
    const avif = (id: string, width: number, height: number, model = 'hdr-avif') =>
      source(id, { model, mimeType: 'image/avif', width, height, hasAlpha: false });

    const fullSdrQual = controlledQualification({
      embeddedSdrBase: true,
      hdrToSdr: true,
      formatConvert: true,
      gamutConvert: true,
    });

    it('prefers a larger authored SDR Source over closer gain-map and HDR-only conversions', async () => {
      const h = harness(
        asset(
          [
            avif('hdr-1080', 1920, 1080),
            jpg('gainmap-1080', 1920, 1080, 'gain-map-jpeg'),
            jpg('authored-4k', 3840, 2160),
          ],
          'hdr-1080',
          {
            'authored-4k': inspected(sdr8),
            'gainmap-1080': inspected(gainMap8),
            'hdr-1080': inspected(hdr10),
          }
        ),
        { qualification: fullSdrQual }
      );
      try {
        const res = await h.deliver(
          { w: '1920', range: 'sdr', format: 'jpg', gamut: 'srgb' },
          { bytes: true }
        );
        expect(res).toMatchObject({
          kind: 'rendition',
          rendition: { sourceId: 'authored-4k', extension: 'jpg' },
        });
        expect(h.resizeJobs[0]).toMatchObject({
          sourceId: 'authored-4k',
          path: 'sdr-resize',
          width: 1920,
          height: 1080,
        });
      } finally {
        await h.runtime.dispose();
      }
    });

    it('prefers a larger embedded authored SDR base over a closer HDR-only conversion when no authored SDR is adequate', async () => {
      const h = harness(
        asset(
          [
            avif('hdr-1080', 1920, 1080),
            jpg('gainmap-4k', 3840, 2160, 'gain-map-jpeg'),
            jpg('authored-720', 1280, 720),
          ],
          'hdr-1080',
          {
            'authored-720': inspected(sdr8),
            'gainmap-4k': inspected(gainMap8),
            'hdr-1080': inspected(hdr10),
          }
        ),
        { qualification: fullSdrQual }
      );
      try {
        const res = await h.deliver(
          { w: '1920', range: 'sdr', format: 'jpg', gamut: 'srgb' },
          { bytes: true }
        );
        expect(res).toMatchObject({
          kind: 'rendition',
          rendition: { sourceId: 'gainmap-4k', extension: 'jpg' },
        });
        expect(h.resizeJobs[0]).toMatchObject({
          sourceId: 'gainmap-4k',
          path: 'embedded-sdr-base',
          range: 'sdr',
          gamut: 'srgb',
        });
      } finally {
        await h.runtime.dispose();
      }
    });

    it('falls back to qualified HDR-to-SDR conversion when authored SDR and embedded base are ineligible', async () => {
      const h = harness(
        asset([avif('hdr-1080', 1920, 1080), jpg('authored-720', 1280, 720)], 'hdr-1080', {
          'authored-720': inspected(sdr8),
          'hdr-1080': inspected(hdr10),
        }),
        { qualification: fullSdrQual }
      );
      try {
        const res = await h.deliver(
          { w: '1920', range: 'sdr', format: 'jpg', gamut: 'srgb' },
          { bytes: true }
        );
        expect(res).toMatchObject({
          kind: 'rendition',
          rendition: { sourceId: 'hdr-1080', extension: 'jpg' },
        });
        expect(h.resizeJobs[0]).toMatchObject({
          sourceId: 'hdr-1080',
          path: 'hdr-to-sdr',
          range: 'sdr',
          gamut: 'srgb',
        });
      } finally {
        await h.runtime.dispose();
      }
    });

    it('preserves Default wide gamut under range=sdr when gamut is omitted (preserve) instead of silently narrowing to sRGB', async () => {
      const h = harness(
        asset(
          [jpg('def-gm-p3', 3840, 2160, 'gain-map-jpeg'), jpg('sec-sdr-srgb', 1920, 1080)],
          'def-gm-p3',
          {
            'def-gm-p3': inspected(gainMap8),
            'sec-sdr-srgb': inspected(sdr8),
          }
        ),
        { qualification: fullSdrQual }
      );
      try {
        // Omitted gamut defaults to preserve (P3 from gain-map Default); sRGB secondary lost P3 gamut!
        const res = await h.deliver({ w: '1920', range: 'sdr' }, { bytes: true });
        expect(res).toMatchObject({
          kind: 'rendition',
          rendition: { sourceId: 'def-gm-p3', facts: { range: 'sdr', gamut: 'p3' } },
        });
      } finally {
        await h.runtime.dispose();
      }
    });

    it('selects the largest eligible authored SDR Source when both axes inherit and Default is in a lower SDR class', async () => {
      const h = harness(
        asset(
          [avif('hdr-def-4k', 3840, 2160), jpg('sdr-1080', 1920, 1080), jpg('sdr-2k', 2560, 1440)],
          'hdr-def-4k',
          {
            'hdr-def-4k': inspected(hdr10),
            'sdr-1080': inspected(sdr8),
            'sdr-2k': inspected(sdr8),
          }
        ),
        { qualification: fullSdrQual }
      );
      try {
        expect(
          await h.deliver({ range: 'sdr', format: 'inherit', gamut: 'inherit' }, { bytes: false })
        ).toMatchObject({ kind: 'rendition', rendition: { sourceId: 'sdr-2k' } });
      } finally {
        await h.runtime.dispose();
      }
    });

    it('prefers an eligible Default within the winning embedded SDR base class when both axes inherit', async () => {
      const h = harness(
        asset(
          [
            jpg('gm-def-2k', 2560, 1440, 'gain-map-jpeg'),
            jpg('gm-4k', 3840, 2160, 'gain-map-jpeg'),
            avif('hdr-8k', 7680, 4320),
          ],
          'gm-def-2k',
          {
            'gm-def-2k': inspected(gainMap8),
            'gm-4k': inspected(gainMap8),
            'hdr-8k': inspected(hdr10),
          }
        ),
        { qualification: fullSdrQual }
      );
      try {
        expect(
          await h.deliver({ range: 'sdr', format: 'inherit', gamut: 'inherit' }, { bytes: false })
        ).toMatchObject({ kind: 'rendition', rendition: { sourceId: 'gm-def-2k' } });
      } finally {
        await h.runtime.dispose();
      }
    });

    it('does not apply SDR precedence when range=inherit and both axes inherit', async () => {
      const h = harness(
        asset([avif('hdr-def-4k', 3840, 2160), jpg('sdr-4k', 3840, 2160)], 'hdr-def-4k', {
          'hdr-def-4k': inspected(hdr10),
          'sdr-4k': inspected(sdr8),
        }),
        { qualification: fullSdrQual }
      );
      try {
        expect(
          await h.deliver(
            { range: 'inherit', format: 'inherit', gamut: 'inherit' },
            { bytes: false }
          )
        ).toMatchObject({ kind: 'rendition', rendition: { sourceId: 'hdr-def-4k' } });
      } finally {
        await h.runtime.dispose();
      }
    });

    it('converts an eligible Default rather than serving an exact same-size sibling when both axes inherit', async () => {
      const h = harness(
        asset(
          [
            jpg('def-jpg', 2000, 1000),
            source('exact-webp', { width: 2000, height: 1000, mimeType: 'image/webp' }),
          ],
          'def-jpg',
          { 'def-jpg': inspected(sdr8), 'exact-webp': inspected(sdr8) }
        ),
        { qualification: fullSdrQual }
      );
      try {
        const res = await h.deliver({ format: 'webp', gamut: 'inherit' }, { bytes: true });
        expect(res).toMatchObject({ kind: 'rendition', rendition: { sourceId: 'def-jpg' } });
        expect(h.resizeJobs).toEqual([
          expect.objectContaining({ sourceId: 'def-jpg', width: 2000, height: 1000 }),
        ]);
      } finally {
        await h.runtime.dispose();
      }
    });

    it('inherits the eligible Default characteristics rather than an exact same-size sibling when both axes inherit', async () => {
      const h = harness(
        asset(
          [
            jpg('def-p3', 2000, 1000),
            source('exact-srgb', { width: 2000, height: 1000, mimeType: 'image/webp' }),
          ],
          'def-p3',
          { 'def-p3': inspected({ ...sdr8, gamut: 'p3' }), 'exact-srgb': inspected(sdr8) }
        ),
        { qualification: fullSdrQual }
      );
      try {
        const res = await h.deliver({ format: 'webp', gamut: 'inherit' }, { bytes: true });
        expect(res).toMatchObject({
          kind: 'rendition',
          rendition: {
            sourceId: 'def-p3',
            facts: { width: 2000, height: 1000, format: 'webp', gamut: 'p3' },
          },
        });
        expect(h.resizeJobs).toEqual([
          expect.objectContaining({ sourceId: 'def-p3', format: 'webp', gamut: 'p3' }),
        ]);
      } finally {
        await h.runtime.dispose();
      }
    });

    it('applies tie-breaks among the largest eligible Sources only when the Default is ineligible and both axes inherit', async () => {
      const h = harness(
        asset(
          [
            png('def-translucent', 4000, 2000, true),
            source('convert-webp', { width: 2000, height: 1000, mimeType: 'image/webp' }),
            jpg('exact-jpg', 2000, 1000),
            jpg('small-jpg', 1000, 500),
          ],
          'def-translucent',
          {
            'def-translucent': inspected({ ...sdr8, alpha: 'fractional' }),
            'convert-webp': inspected(sdr8),
            'exact-jpg': inspected(sdr8),
            'small-jpg': inspected(sdr8),
          }
        ),
        { qualification: fullSdrQual }
      );
      try {
        const res = await h.deliver(
          { format: 'jpg', gamut: 'inherit', transparency: 'inherit' },
          { bytes: true }
        );
        expect(res).toMatchObject({ kind: 'rendition', rendition: { sourceId: 'exact-jpg' } });
        expect(h.resizeJobs).toEqual([]);
        expect(h.reads).toEqual(['exact-jpg']);
      } finally {
        await h.runtime.dispose();
      }
    });

    it('uses eligible Default native dimensions rather than a larger sibling when both axes inherit', async () => {
      const h = harness(
        asset(
          [
            jpg('def-jpg-2k', 2000, 1000),
            source('big-webp-4k', { width: 4000, height: 2000, mimeType: 'image/webp' }),
          ],
          'def-jpg-2k',
          { 'def-jpg-2k': inspected(sdr8), 'big-webp-4k': inspected(sdr8) }
        ),
        { qualification: fullSdrQual }
      );
      try {
        const res = await h.deliver({ format: 'webp', gamut: 'inherit' }, { bytes: true });
        expect(res).toMatchObject({
          kind: 'rendition',
          rendition: {
            sourceId: 'def-jpg-2k',
            facts: { width: 2000, height: 1000, format: 'webp' },
          },
        });
      } finally {
        await h.runtime.dispose();
      }
    });

    it('enforces SDR precedence for omitted range (preserve against SDR Default) when Default is ineligible', async () => {
      const h = harness(
        asset(
          [
            png('def-sdr-png', 1920, 1080),
            jpg('sdr-jpg-1080', 1920, 1080),
            jpg('gm-jpg-4k', 3840, 2160, 'gain-map-jpeg'),
          ],
          'def-sdr-png',
          {
            // Unknown depth keeps the PNG Default from converting to JPEG.
            'def-sdr-png': inspected({ ...sdr8, depth: null }),
            'sdr-jpg-1080': inspected(sdr8),
            'gm-jpg-4k': inspected(gainMap8),
          }
        ),
        { qualification: controlledQualification({ embeddedSdrBase: true, gamutConvert: true }) }
      );
      try {
        expect(
          await h.deliver({ format: 'jpg', gamut: 'inherit' }, { bytes: false })
        ).toMatchObject({ kind: 'rendition', rendition: { sourceId: 'sdr-jpg-1080' } });
      } finally {
        await h.runtime.dispose();
      }
    });

    it('lets a Default that converts to the requested format win over a same-size sibling', async () => {
      const h = harness(
        asset([png('def-sdr-png', 1920, 1080), jpg('sdr-jpg-1080', 1920, 1080)], 'def-sdr-png', {
          'def-sdr-png': inspected(sdr8),
          'sdr-jpg-1080': inspected(sdr8),
        })
      );
      try {
        expect(
          await h.deliver({ format: 'jpg', gamut: 'inherit' }, { bytes: false })
        ).toMatchObject({ kind: 'rendition', rendition: { sourceId: 'def-sdr-png' } });
      } finally {
        await h.runtime.dispose();
      }
    });

    it('resolves all inherited characteristics from the one selected Source without mixing provenance', async () => {
      const h = harness(
        asset(
          [
            png('def-1080', 1920, 1080, true),
            jpg('sec-a', 2560, 1420),
            source('sec-b', { width: 3840, height: 2160, mimeType: 'image/webp' }),
          ],
          'def-1080',
          {
            'def-1080': inspected({ ...sdr8, alpha: 'fractional' }),
            'sec-a': inspected({ ...sdr8, gamut: 'p3' }),
            'sec-b': inspected({ ...sdr8, gamut: 'rec2020' }),
          }
        )
      );
      try {
        const res = await h.deliver(
          {
            w: '2000',
            format: 'inherit',
            gamut: 'inherit',
            depth: 'inherit',
            transparency: 'inherit',
            range: 'inherit',
            motion: 'inherit',
          },
          { bytes: true }
        );
        expect(res).toMatchObject({
          kind: 'rendition',
          rendition: {
            sourceId: 'sec-a',
            extension: 'jpg',
            facts: { width: 2000, height: 1109, format: 'jpg', gamut: 'p3', alpha: 'opaque' },
          },
        });
      } finally {
        await h.runtime.dispose();
      }
    });

    it('prefers exact Source bytes over converting Default at equal concrete area', async () => {
      const h = harness(
        asset(
          [
            jpg('def-jpg', 1920, 1080),
            source('sec-webp', { width: 1920, height: 1080, mimeType: 'image/webp' }),
          ],
          'def-jpg',
          { 'def-jpg': inspected(sdr8), 'sec-webp': inspected(sdr8) }
        ),
        { qualification: controlledQualification({ formatConvert: true }) }
      );
      try {
        const res = await h.deliver({ w: '1920', format: 'webp', gamut: 'srgb' }, { bytes: true });
        expect(res).toMatchObject({ kind: 'rendition', rendition: { sourceId: 'sec-webp' } });
        expect(h.resizeJobs).toEqual([]);
      } finally {
        await h.runtime.dispose();
      }
    });

    it('breaks equal-area processed ties by least processing steps before Default or identity', async () => {
      const qual = controlledQualification({ formatConvert: true, gamutConvert: true });
      const h1 = harness(
        asset(
          [
            jpg('def-p3-jpg', 3840, 2160),
            jpg('srgb-jpg', 3840, 2160),
            source('srgb-webp', { width: 3840, height: 2160, mimeType: 'image/webp' }),
          ],
          'def-p3-jpg',
          {
            'def-p3-jpg': inspected({ ...sdr8, gamut: 'p3' }),
            'srgb-jpg': inspected(sdr8),
            'srgb-webp': inspected(sdr8),
          }
        ),
        { qualification: qual }
      );
      try {
        // resize-only (1) < resize+format (2) < resize+format+gamut (3).
        expect(
          await h1.deliver({ w: '1920', format: 'webp', gamut: 'srgb' }, { bytes: false })
        ).toMatchObject({ kind: 'rendition', rendition: { sourceId: 'srgb-webp' } });
      } finally {
        await h1.runtime.dispose();
      }

      const h2 = harness(
        asset([jpg('def-p3-jpg', 3840, 2160), jpg('srgb-jpg', 3840, 2160)], 'def-p3-jpg', {
          'def-p3-jpg': inspected({ ...sdr8, gamut: 'p3' }),
          'srgb-jpg': inspected(sdr8),
        }),
        { qualification: qual }
      );
      try {
        // resize+format (2) < Default resize+format+gamut (3).
        expect(
          await h2.deliver({ w: '1920', format: 'webp', gamut: 'srgb' }, { bytes: false })
        ).toMatchObject({ kind: 'rendition', rendition: { sourceId: 'srgb-jpg' } });
      } finally {
        await h2.runtime.dispose();
      }
    });

    it('prefers an already-opaque Source over a transparent Source at equal area under transparency=<color> (no phantom alpha step)', async () => {
      const qual = controlledQualification({ backgroundComposite: true });
      const h = harness(
        asset(
          [png('def-alpha', 3840, 2160, true), png('sec-opaque', 3840, 2160, false)],
          'def-alpha',
          {
            'def-alpha': inspected({ ...sdr8, alpha: 'fractional' }),
            'sec-opaque': inspected({ ...sdr8, alpha: 'opaque' }),
          }
        ),
        { qualification: qual }
      );
      try {
        // sec-opaque needs only resize (1 step); def-alpha needs resize + background composite (2 steps).
        expect(
          await h.deliver({ w: '1920', transparency: '#ffffff' }, { bytes: false })
        ).toMatchObject({ kind: 'rendition', rendition: { sourceId: 'sec-opaque' } });
      } finally {
        await h.runtime.dispose();
      }
    });

    it('ranks by smallest adequate actual area before exactness on single-axis inherit', async () => {
      const h = harness(
        asset([jpg('exact-larger', 1920, 1100), jpg('smaller-area', 1921, 1070)], 'exact-larger', {
          'exact-larger': inspected(sdr8),
          'smaller-area': inspected(sdr8),
        })
      );
      try {
        const res = await h.deliver({ w: '1920' }, { bytes: true });
        expect(res).toMatchObject({
          kind: 'rendition',
          rendition: { sourceId: 'smaller-area', facts: { width: 1920, height: 1069 } },
        });
      } finally {
        await h.runtime.dispose();
      }
    });

    it('excludes a larger opaque PNG in favor of a smaller fractional-alpha PNG when both axes inherit and Default is ineligible', async () => {
      const h = harness(
        asset(
          [
            source('def-webp-alpha', {
              width: 1280,
              height: 720,
              mimeType: 'image/avif',
              hasAlpha: true,
            }),
            png('big-opaque', 3840, 2160, false),
            png('small-alpha', 2560, 1440, true),
          ],
          'def-webp-alpha',
          {
            'def-webp-alpha': inspected({ ...sdr8, alpha: 'fractional' }),
            'big-opaque': inspected({ ...sdr8, alpha: 'opaque' }),
            'small-alpha': inspected({ ...sdr8, alpha: 'fractional' }),
          }
        )
      );
      try {
        // Both axes inherit selects largest eligible PNG: 4K opaque would win if not excluded for lost alpha.
        expect(await h.deliver({ format: 'png' }, { bytes: false })).toMatchObject({
          kind: 'rendition',
          rendition: { sourceId: 'small-alpha' },
        });
      } finally {
        await h.runtime.dispose();
      }
    });

    it('excludes a closer sRGB Source in favor of a faithful P3 Source under gamut=preserve even when wider-gamut conversion is qualified', async () => {
      const h = harness(
        asset(
          [
            png('def-p3', 1280, 720),
            jpg('closer-srgb', 2000, 1125),
            jpg('faithful-p3', 2560, 1440),
          ],
          'def-p3',
          {
            'def-p3': inspected({ ...sdr8, gamut: 'p3' }),
            'closer-srgb': inspected({ ...sdr8, gamut: 'srgb' }),
            'faithful-p3': inspected({ ...sdr8, gamut: 'p3' }),
          }
        ),
        { qualification: controlledQualification({ gamutConvert: true }) }
      );
      try {
        expect(await h.deliver({ w: '1920', format: 'jpg' }, { bytes: false })).toMatchObject({
          kind: 'rendition',
          rendition: { sourceId: 'faithful-p3' },
        });
      } finally {
        await h.runtime.dispose();
      }
    });

    it('excludes a closer 8-bit Source in favor of a faithful 16-bit Source under depth=preserve even when depth conversion is qualified', async () => {
      const h = harness(
        asset(
          [png('def-16', 1280, 720), png('closer-8', 2000, 1125), png('faithful-16', 2560, 1440)],
          'def-16',
          {
            'def-16': inspected({ ...sdr8, depth: { kind: 'single', bits: 16 } }),
            'closer-8': inspected({ ...sdr8, depth: { kind: 'single', bits: 8 } }),
            'faithful-16': inspected({ ...sdr8, depth: { kind: 'single', bits: 16 } }),
          }
        ),
        { qualification: controlledQualification({ depthConvert: true }) }
      );
      try {
        expect(await h.deliver({ w: '1920', depth: 'preserve' }, { bytes: false })).toMatchObject({
          kind: 'rendition',
          rendition: { sourceId: 'faithful-16' },
        });
      } finally {
        await h.runtime.dispose();
      }
    });

    it('excludes a larger SDR Source in favor of a smaller HDR Source under range=hdr when both axes inherit', async () => {
      const h = harness(
        asset(
          [
            jpg('def-sdr', 1280, 720),
            avif('big-sdr', 3840, 2160, 'sdr-avif'),
            avif('small-hdr', 2560, 1440),
          ],
          'def-sdr',
          {
            'def-sdr': inspected(sdr8),
            'big-sdr': inspected({ ...sdr8, gamut: 'rec2020' }),
            'small-hdr': inspected(hdr10),
          }
        ),
        { qualification: controlledQualification({ hdrResize: true }) }
      );
      try {
        expect(
          await h.deliver({ format: 'avif', range: 'hdr', gamut: 'inherit' }, { bytes: false })
        ).toMatchObject({ kind: 'rendition', rendition: { sourceId: 'small-hdr' } });
      } finally {
        await h.runtime.dispose();
      }
    });

    it('excludes a larger static Source in favor of a smaller animated Source under motion=animated when both axes inherit', async () => {
      const h = harness(
        asset(
          [
            png('def-static-png', 1280, 720),
            source('big-static', { width: 3840, height: 2160, mimeType: 'image/webp' }),
            source('small-anim', {
              width: 1920,
              height: 1080,
              mimeType: 'image/webp',
              model: 'animated-sdr-webp',
              animation: { frames: 3, loop: 0, delaysMs: [50, 50, 50] },
            }),
          ],
          'def-static-png',
          {
            'def-static-png': inspected(sdr8),
            'big-static': inspected(sdr8),
            'small-anim': inspected(sdr8),
          }
        )
      );
      try {
        expect(
          await h.deliver(
            { format: 'webp', motion: 'animated', gamut: 'inherit' },
            { bytes: false }
          )
        ).toMatchObject({ kind: 'rendition', rendition: { sourceId: 'small-anim' } });
      } finally {
        await h.runtime.dispose();
      }
    });

    it('excludes a closer original-only Source with unknown gamut in favor of a larger fully inspected Source for resize', async () => {
      const h = harness(
        asset(
          [jpg('closer-unknown', 2000, 1125), jpg('larger-known', 2560, 1440)],
          'closer-unknown',
          {
            'closer-unknown': inspected({ ...sdr8, gamut: null }),
            'larger-known': inspected(sdr8),
          }
        )
      );
      try {
        expect(await h.deliver({ w: '1920', gamut: 'inherit' }, { bytes: false })).toMatchObject({
          kind: 'rendition',
          rendition: { sourceId: 'larger-known' },
        });
      } finally {
        await h.runtime.dispose();
      }
    });

    it('rejects format conversions that cannot represent preserved or inherited alpha (JPEG with alpha, GIF with fractional alpha)', async () => {
      const qual = controlledQualification({ formatConvert: true });
      const h = harness(
        asset(
          [
            png('def-frac', 1920, 1080, true),
            png('bin-png', 2560, 1440, true),
            png('opaque-png', 2560, 1440, false),
          ],
          'def-frac',
          {
            'def-frac': inspected({ ...sdr8, alpha: 'fractional' }),
            'bin-png': inspected({ ...sdr8, alpha: 'binary' }),
            'opaque-png': inspected({ ...sdr8, alpha: 'opaque' }),
          }
        ),
        { qualification: qual }
      );
      try {
        // Default is fractional alpha: transparency=preserve rejects JPEG and GIF!
        expect(await h.deliver({ format: 'jpg' }, { bytes: false })).toEqual({
          kind: 'unsupported',
        });
        expect(await h.deliver({ format: 'gif' }, { bytes: false })).toEqual({
          kind: 'unsupported',
        });
        // transparency=inherit on fractional PNG also rejects JPEG and GIF, but selects opaque-png for JPEG and bin-png for GIF!
        expect(
          await h.deliver({ w: '2000', format: 'jpg', transparency: 'inherit' }, { bytes: false })
        ).toMatchObject({ kind: 'rendition', rendition: { sourceId: 'opaque-png' } });
        expect(
          await h.deliver({ w: '2000', format: 'gif', transparency: 'inherit' }, { bytes: false })
        ).toMatchObject({ kind: 'rendition', rendition: { sourceId: 'bin-png' } });
        // Explicit transparency=coerce succeeds for JPEG.
        expect(
          await h.deliver({ format: 'jpg', transparency: 'coerce' }, { bytes: false })
        ).toMatchObject({
          kind: 'rendition',
          rendition: { sourceId: 'def-frac', extension: 'jpg' },
        });
      } finally {
        await h.runtime.dispose();
      }
    });

    it('rejects a misbehaving qualification fixture whose declared output violates format alpha capability', async () => {
      const brokenQual: RenditionQualification = {
        qualify: () => ({
          path: 'convert',
          format: 'jpg',
          mimeType: 'image/jpeg',
          motion: 'static',
          range: 'sdr',
          gamut: 'srgb',
          depth: { kind: 'single', bits: 8 },
          alpha: 'fractional',
          gamutOperation: 'keep',
          alphaOperation: { kind: 'keep' },
        }),
        mayQualify: () => false,
        outputs: () => [],
      };
      const h = harness(
        asset([png('def', 2000, 1000, true)], 'def', {
          def: inspected({ ...sdr8, alpha: 'fractional' }),
        }),
        { qualification: brokenQual }
      );
      try {
        expect(
          await h.deliver({ format: 'jpg', transparency: 'coerce' }, { bytes: false })
        ).toEqual({ kind: 'unsupported' });
        expect(
          await h.deliver({ format: 'jpg', transparency: 'inherit' }, { bytes: false })
        ).toEqual({ kind: 'unsupported' });
      } finally {
        await h.runtime.dispose();
      }
    });

    it('retains both gain-map coded depths for HDR depth=preserve and rejects single-layer or mismatched map depth', async () => {
      const h = harness(
        asset(
          [
            jpg('def-gm', 1920, 1080, 'gain-map-jpeg'),
            jpg('match-gm', 2560, 1440, 'gain-map-jpeg'),
            jpg('diff-map-gm', 3840, 2160, 'gain-map-jpeg'),
            avif('single-hdr', 2560, 1440),
          ],
          'def-gm',
          {
            'def-gm': inspected(gainMap8),
            'match-gm': inspected(gainMap8),
            'diff-map-gm': inspected({
              ...gainMap8,
              depth: { kind: 'gain-map', baseBits: 8, mapBits: 10 },
            }),
            'single-hdr': inspected({ ...hdr10, depth: { kind: 'single', bits: 8 } }),
          }
        ),
        { qualification: fullSdrQual }
      );
      try {
        expect(
          await h.deliver({ w: '2560', range: 'hdr', depth: 'preserve' }, { bytes: false })
        ).toMatchObject({ kind: 'rendition', rendition: { sourceId: 'match-gm' } });
        expect(
          await h.deliver({ w: '3840', range: 'hdr', depth: 'preserve' }, { bytes: false })
        ).toEqual({ kind: 'unsupported' });
        expect(
          await h.deliver(
            { w: '2560', format: 'avif', range: 'hdr', depth: 'preserve', gamut: 'inherit' },
            { bytes: false }
          )
        ).toEqual({ kind: 'unsupported' });
      } finally {
        await h.runtime.dispose();
      }
    });

    it('extracts gain-map SDR base preserving baseBits under explicit range=sdr and depth=preserve', async () => {
      const h = harness(
        asset([jpg('def-gm', 1920, 1080, 'gain-map-jpeg')], 'def-gm', {
          'def-gm': inspected(gainMap8),
        }),
        { qualification: fullSdrQual }
      );
      try {
        const res = await h.deliver(
          { range: 'sdr', depth: 'preserve', gamut: 'srgb' },
          { bytes: true }
        );
        expect(res).toMatchObject({
          kind: 'rendition',
          rendition: {
            sourceId: 'def-gm',
            facts: { range: 'sdr', depth: { kind: 'single', bits: 8 } },
          },
        });
      } finally {
        await h.runtime.dispose();
      }
    });

    it('rejects both exact and resized 8-bit SDR secondaries under range=inherit and depth=preserve against a gain-map Default', async () => {
      const h = harness(
        asset(
          [
            jpg('def-gm', 1280, 720, 'gain-map-jpeg'),
            jpg('sdr-exact', 1920, 1080),
            jpg('sdr-resize', 3840, 2160),
          ],
          'def-gm',
          {
            'def-gm': inspected(gainMap8),
            'sdr-exact': inspected(sdr8),
            'sdr-resize': inspected(sdr8),
          }
        )
      );
      try {
        expect(
          await h.deliver(
            { w: '1920', range: 'inherit', gamut: 'inherit', depth: 'preserve' },
            { bytes: false }
          )
        ).toEqual({ kind: 'unsupported' });
        expect(
          await h.deliver(
            { w: '2560', range: 'inherit', gamut: 'inherit', depth: 'preserve' },
            { bytes: false }
          )
        ).toEqual({ kind: 'unsupported' });
      } finally {
        await h.runtime.dispose();
      }
    });

    it('rejects a gain-map secondary under range=hdr and depth=preserve against a single-depth HDR Default', async () => {
      const h = harness(
        asset(
          [avif('def-single-hdr', 1280, 720), jpg('sec-gm', 3840, 2160, 'gain-map-jpeg')],
          'def-single-hdr',
          {
            'def-single-hdr': inspected({
              ...hdr10,
              gamut: 'p3',
              depth: { kind: 'single', bits: 8 },
            }),
            'sec-gm': inspected(gainMap8),
          }
        ),
        { qualification: controlledQualification({ hdrResize: true, formatConvert: true }) }
      );
      try {
        expect(
          await h.deliver(
            { w: '1920', range: 'hdr', depth: 'preserve', format: 'jpg' },
            { bytes: false }
          )
        ).toEqual({ kind: 'unsupported' });
      } finally {
        await h.runtime.dispose();
      }
    });

    it('keeps general depth preservation Default-relative when a 10-bit HDR Default faces an 8-bit gain-map SDR base', async () => {
      const h = harness(
        asset(
          [avif('def-hdr-10', 1920, 1080), jpg('sec-gm-8', 1920, 1080, 'gain-map-jpeg')],
          'def-hdr-10',
          {
            'def-hdr-10': inspected(hdr10),
            'sec-gm-8': inspected(gainMap8),
          }
        ),
        {
          qualification: controlledQualification({
            embeddedSdrBase: true,
            formatConvert: true,
            gamutConvert: true,
          }),
        }
      );
      try {
        expect(
          await h.deliver(
            { range: 'sdr', depth: 'preserve', format: 'jpg', gamut: 'srgb' },
            { bytes: false }
          )
        ).toEqual({ kind: 'unsupported' });
      } finally {
        await h.runtime.dispose();
      }
    });

    it('resolves depth=inherit to baseBits when extracting an SDR base from a gain-map Source', async () => {
      const h = harness(
        asset([jpg('def-gm', 1920, 1080, 'gain-map-jpeg')], 'def-gm', {
          'def-gm': inspected(gainMap8),
        }),
        { qualification: fullSdrQual }
      );
      try {
        const res = await h.deliver(
          { range: 'sdr', depth: 'inherit', gamut: 'srgb' },
          { bytes: true }
        );
        expect(res).toMatchObject({
          kind: 'rendition',
          rendition: {
            sourceId: 'def-gm',
            facts: { range: 'sdr', depth: { kind: 'single', bits: 8 } },
          },
        });
      } finally {
        await h.runtime.dispose();
      }
    });

    it('reports metadata-pending for a pending HDR Default when HDR-to-SDR conversion is qualified', async () => {
      const h = harness(
        asset([avif('pending-hdr', 3840, 2160)], 'pending-hdr', {
          'pending-hdr': { status: 'pending', retryAt: Date.now() + 3000, facts: null },
        }),
        { qualification: controlledQualification({ hdrToSdr: true, formatConvert: true }) }
      );
      try {
        expect(
          await h.deliver({ w: '1920', range: 'sdr', format: 'jpg' }, { bytes: false })
        ).toMatchObject({ kind: 'metadata-pending' });
      } finally {
        await h.runtime.dispose();
      }
    });

    it('reports metadata-pending for a pending SDR Default when an inspected gain-map secondary qualifies via conversion (including exact geometry)', async () => {
      const h = harness(
        asset(
          [
            jpg('def-sdr', 1280, 720),
            jpg('gm-exact', 1920, 1080, 'gain-map-jpeg'),
            jpg('gm-4k', 3840, 2160, 'gain-map-jpeg'),
          ],
          'def-sdr',
          {
            'def-sdr': { status: 'pending', retryAt: Date.now() + 3000, facts: null },
            'gm-exact': inspected(gainMap8),
            'gm-4k': inspected(gainMap8),
          }
        ),
        { qualification: controlledQualification({ embeddedSdrBase: true, gamutConvert: true }) }
      );
      try {
        expect(await h.deliver({ w: '2560', format: 'jpg' }, { bytes: false })).toMatchObject({
          kind: 'metadata-pending',
        });
        expect(
          await h.deliver({ w: '1920', format: 'jpg', range: 'sdr' }, { bytes: false })
        ).toMatchObject({ kind: 'metadata-pending' });
      } finally {
        await h.runtime.dispose();
      }
    });

    it('reports metadata-pending when an authored SDR secondary is pending against an inspected gain-map Default under range=sdr and depth=preserve', async () => {
      const hPending = harness(
        asset([jpg('def-gm', 1280, 720, 'gain-map-jpeg'), jpg('sec-sdr', 3840, 2160)], 'def-gm', {
          'def-gm': inspected(gainMap8),
          'sec-sdr': { status: 'pending', retryAt: Date.now() + 3000, facts: null },
        })
      );
      try {
        expect(
          await hPending.deliver(
            { w: '1920', range: 'sdr', depth: 'preserve', gamut: 'inherit' },
            { bytes: false }
          )
        ).toMatchObject({ kind: 'metadata-pending' });
      } finally {
        await hPending.runtime.dispose();
      }
    });

    it('returns unsupported rather than metadata-pending for a pending non-SDR secondary under range=preserve against an inspected HDR Default with default SDR resize qualification', async () => {
      const h = harness(
        asset([avif('def-hdr', 1280, 720), jpg('sec-gm', 3840, 2160, 'gain-map-jpeg')], 'def-hdr', {
          'def-hdr': inspected(hdr10),
          'sec-gm': { status: 'pending', retryAt: Date.now() + 3000, facts: null },
        })
      );
      try {
        expect(await h.deliver({ w: '1920', format: 'jpg' }, { bytes: false })).toEqual({
          kind: 'unsupported',
        });
      } finally {
        await h.runtime.dispose();
      }
    });

    it('returns unsupported rather than metadata-pending when target format cannot represent preserved or inherited alpha', async () => {
      const qual = controlledQualification({ formatConvert: true });
      const hPreserve = harness(
        asset(
          [png('def-frac', 1280, 720, true), png('sec-pending', 3840, 2160, true)],
          'def-frac',
          {
            'def-frac': inspected({ ...sdr8, alpha: 'fractional' }),
            'sec-pending': { status: 'pending', retryAt: Date.now() + 3000, facts: null },
          }
        ),
        { qualification: qual }
      );
      try {
        expect(await hPreserve.deliver({ w: '1920', format: 'jpg' }, { bytes: false })).toEqual({
          kind: 'unsupported',
        });
        expect(await hPreserve.deliver({ w: '1920', format: 'gif' }, { bytes: false })).toEqual({
          kind: 'unsupported',
        });
      } finally {
        await hPreserve.runtime.dispose();
      }
    });

    it('returns unsupported rather than metadata-pending for a pending Default when an inspected fractional-alpha secondary targets JPEG with transparency=inherit', async () => {
      const h = harness(
        asset(
          [png('def-pending', 1280, 720, true), png('sec-frac', 3840, 2160, true)],
          'def-pending',
          {
            'def-pending': { status: 'pending', retryAt: Date.now() + 3000, facts: null },
            'sec-frac': inspected({ ...sdr8, alpha: 'fractional' }),
          }
        ),
        { qualification: controlledQualification({ formatConvert: true }) }
      );
      try {
        expect(
          await h.deliver({ w: '1920', format: 'jpg', transparency: 'inherit' }, { bytes: false })
        ).toEqual({ kind: 'unsupported' });
      } finally {
        await h.runtime.dispose();
      }
    });

    it('behaves identically when a qualification wraps defaultRenditionQualification without reference equality', async () => {
      const wrapped: RenditionQualification = {
        qualify: (input) => defaultRenditionQualification.qualify(input),
        mayQualify: (input) => defaultRenditionQualification.mayQualify(input),
        outputs: (...input) => defaultRenditionQualification.outputs(...input),
      };
      const h = harness(
        asset([png('def-10', 1920, 1080), png('sec', 3840, 2160)], 'def-10', {
          'def-10': inspected({ ...sdr8, depth: { kind: 'single', bits: 10 } }),
          sec: { status: 'pending', retryAt: Date.now() + 3000, facts: null },
        }),
        { qualification: wrapped }
      );
      try {
        expect(await h.deliver({ w: '2400', depth: 'preserve' }, { bytes: false })).toEqual({
          kind: 'unsupported',
        });
      } finally {
        await h.runtime.dispose();
      }
    });

    it('rejects exact-geometry pending JPEG and WebP secondaries when 16-bit PNG Default is inspected under depth=preserve', async () => {
      const h = harness(
        asset(
          [
            png('def-16', 1920, 1080),
            jpg('pending-jpg', 3840, 2160),
            source('pending-webp', { width: 2560, height: 1440, mimeType: 'image/webp' }),
          ],
          'def-16',
          {
            'def-16': inspected({ ...sdr8, depth: { kind: 'single', bits: 16 } }),
            'pending-jpg': { status: 'pending', retryAt: Date.now() + 3000, facts: null },
            'pending-webp': { status: 'pending', retryAt: Date.now() + 3000, facts: null },
          }
        )
      );
      try {
        expect(
          await h.deliver({ w: '3840', format: 'jpg', depth: 'preserve' }, { bytes: false })
        ).toEqual({ kind: 'unsupported' });
        expect(
          await h.deliver({ w: '2560', format: 'webp', depth: 'preserve' }, { bytes: false })
        ).toEqual({ kind: 'unsupported' });
      } finally {
        await h.runtime.dispose();
      }
    });

    it('returns unsupported rather than metadata-pending for an exact-geometry pending SDR secondary under range=inherit and depth=preserve against a gain-map Default', async () => {
      const h = harness(
        asset(
          [
            source('def-gm', {
              width: 1280,
              height: 720,
              mimeType: 'image/jpeg',
              model: 'gain-map-jpeg',
            }),
            jpg('sec-sdr-pending', 1920, 1080),
          ],
          'def-gm',
          {
            'def-gm': inspected({
              range: 'hdr',
              gamut: 'p3',
              depth: { kind: 'gain-map', baseBits: 8, mapBits: 8 },
              alpha: 'opaque',
            }),
            'sec-sdr-pending': { status: 'pending', retryAt: Date.now() + 3000, facts: null },
          }
        )
      );
      try {
        expect(
          await h.deliver(
            { w: '1920', range: 'inherit', gamut: 'inherit', depth: 'preserve' },
            { bytes: false }
          )
        ).toEqual({ kind: 'unsupported' });
      } finally {
        await h.runtime.dispose();
      }
    });

    it('returns unsupported rather than metadata-pending for an exact-geometry pending SDR WebP secondary under range=sdr and depth=preserve against a 10-bit-base gain-map Default', async () => {
      const h = harness(
        asset(
          [
            source('def-gm10', {
              width: 1280,
              height: 720,
              mimeType: 'image/avif',
              model: 'gain-map-avif',
            }),
            source('sec-webp-pending', {
              width: 1920,
              height: 1080,
              mimeType: 'image/webp',
              model: 'sdr-webp',
            }),
          ],
          'def-gm10',
          {
            'def-gm10': inspected({
              range: 'hdr',
              gamut: 'p3',
              depth: { kind: 'gain-map', baseBits: 10, mapBits: 8 },
              alpha: 'opaque',
            }),
            'sec-webp-pending': { status: 'pending', retryAt: Date.now() + 3000, facts: null },
          }
        )
      );
      try {
        expect(
          await h.deliver(
            { w: '1920', format: 'webp', range: 'sdr', gamut: 'inherit', depth: 'preserve' },
            { bytes: false }
          )
        ).toEqual({ kind: 'unsupported' });
      } finally {
        await h.runtime.dispose();
      }
    });

    it('returns unsupported rather than metadata-pending for an exact-geometry pending GIF secondary under depth=preserve against a 16-bit PNG Default', async () => {
      const h = harness(
        asset(
          [
            png('def-16', 1280, 720),
            source('sec-gif-pending', {
              width: 1920,
              height: 1080,
              mimeType: 'image/gif',
              model: 'sdr-gif',
            }),
          ],
          'def-16',
          {
            'def-16': inspected({ ...sdr8, depth: { kind: 'single', bits: 16 } }),
            'sec-gif-pending': { status: 'pending', retryAt: Date.now() + 3000, facts: null },
          }
        )
      );
      try {
        expect(
          await h.deliver({ w: '1920', format: 'gif', depth: 'preserve' }, { bytes: false })
        ).toEqual({ kind: 'unsupported' });
      } finally {
        await h.runtime.dispose();
      }
    });

    it('returns unsupported rather than metadata-pending for a pending SDR transform candidate under range=inherit and depth=preserve against a gain-map Default', async () => {
      const h = harness(
        asset(
          [
            source('def-gm', {
              width: 1280,
              height: 720,
              mimeType: 'image/jpeg',
              model: 'gain-map-jpeg',
            }),
            jpg('sec-sdr-pending', 3840, 2160),
          ],
          'def-gm',
          {
            'def-gm': inspected({
              range: 'hdr',
              gamut: 'p3',
              depth: { kind: 'gain-map', baseBits: 8, mapBits: 8 },
              alpha: 'opaque',
            }),
            'sec-sdr-pending': { status: 'pending', retryAt: Date.now() + 3000, facts: null },
          }
        ),
        { qualification: controlledQualification({ hdrResize: true }) }
      );
      try {
        expect(
          await h.deliver(
            { w: '1920', range: 'inherit', gamut: 'inherit', depth: 'preserve' },
            { bytes: false }
          )
        ).toEqual({ kind: 'unsupported' });
      } finally {
        await h.runtime.dispose();
      }
    });

    it('returns unsupported rather than metadata-pending for a pending SDR secondary targeting range=hdr with a conversion qualification', async () => {
      const h = harness(
        asset([jpg('def-sdr', 1280, 720), jpg('sec-sdr-pending', 3840, 2160)], 'def-sdr', {
          'def-sdr': inspected(sdr8),
          'sec-sdr-pending': { status: 'pending', retryAt: Date.now() + 3000, facts: null },
        }),
        { qualification: controlledQualification({ hdrResize: true, formatConvert: true }) }
      );
      try {
        expect(
          await h.deliver(
            { w: '1920', range: 'hdr', format: 'avif', gamut: 'inherit' },
            { bytes: false }
          )
        ).toEqual({ kind: 'unsupported' });
      } finally {
        await h.runtime.dispose();
      }
    });

    it('returns unsupported rather than metadata-pending for a pending animated secondary targeting JPEG under motion=inherit', async () => {
      const h = harness(
        asset(
          [
            jpg('def-static', 1280, 720),
            source('sec-anim-pending', {
              width: 3840,
              height: 2160,
              mimeType: 'image/webp',
              model: 'animated-sdr-webp',
              animation: { frames: 6, loop: 0, delaysMs: [100, 100, 100, 100, 100, 100] },
            }),
          ],
          'def-static',
          {
            'def-static': inspected(sdr8),
            'sec-anim-pending': { status: 'pending', retryAt: Date.now() + 3000, facts: null },
          }
        ),
        { qualification: controlledQualification({ formatConvert: true }) }
      );
      try {
        expect(
          await h.deliver(
            { w: '1920', format: 'jpg', motion: 'inherit', gamut: 'inherit' },
            { bytes: false }
          )
        ).toEqual({ kind: 'unsupported' });
      } finally {
        await h.runtime.dispose();
      }
    });

    it('returns unsupported rather than metadata-pending for a pending secondary targeting GIF under range=preserve against an inspected HDR Default', async () => {
      const h = harness(
        asset(
          [
            source('def-hdr', {
              width: 1280,
              height: 720,
              mimeType: 'image/avif',
              model: 'hdr-avif',
            }),
            source('sec-pending', {
              width: 3840,
              height: 2160,
              mimeType: 'image/avif',
              model: 'hdr-avif',
            }),
          ],
          'def-hdr',
          {
            'def-hdr': inspected({
              range: 'hdr',
              gamut: 'p3',
              depth: { kind: 'single', bits: 10 },
              alpha: 'opaque',
            }),
            'sec-pending': { status: 'pending', retryAt: Date.now() + 3000, facts: null },
          }
        ),
        { qualification: controlledQualification({ hdrResize: true, formatConvert: true }) }
      );
      try {
        expect(
          await h.deliver(
            { w: '1920', format: 'gif', range: 'preserve', gamut: 'inherit' },
            { bytes: false }
          )
        ).toEqual({ kind: 'unsupported' });
      } finally {
        await h.runtime.dispose();
      }
    });

    it('returns unsupported rather than metadata-pending for a pending Default when an inspected HDR secondary targets GIF under range=inherit', async () => {
      const h = harness(
        asset(
          [
            source('def-pending', {
              width: 1280,
              height: 720,
              mimeType: 'image/avif',
              model: 'hdr-avif',
            }),
            source('sec-hdr', {
              width: 3840,
              height: 2160,
              mimeType: 'image/avif',
              model: 'hdr-avif',
            }),
          ],
          'def-pending',
          {
            'def-pending': { status: 'pending', retryAt: Date.now() + 3000, facts: null },
            'sec-hdr': inspected({
              range: 'hdr',
              gamut: 'p3',
              depth: { kind: 'single', bits: 10 },
              alpha: 'opaque',
            }),
          }
        ),
        { qualification: controlledQualification({ hdrResize: true, formatConvert: true }) }
      );
      try {
        expect(
          await h.deliver(
            { w: '1920', format: 'gif', range: 'inherit', gamut: 'preserve' },
            { bytes: false }
          )
        ).toEqual({ kind: 'unsupported' });
      } finally {
        await h.runtime.dispose();
      }
    });

    it('returns metadata-pending for an exact-geometry pending gain-map secondary under range=inherit and depth=preserve against a gain-map Default', async () => {
      const h = harness(
        asset(
          [
            source('def-gm', {
              width: 1280,
              height: 720,
              mimeType: 'image/jpeg',
              model: 'gain-map-jpeg',
            }),
            source('sec-gm-pending', {
              width: 1920,
              height: 1080,
              mimeType: 'image/jpeg',
              model: 'gain-map-jpeg',
            }),
          ],
          'def-gm',
          {
            'def-gm': inspected({
              range: 'hdr',
              gamut: 'p3',
              depth: { kind: 'gain-map', baseBits: 8, mapBits: 8 },
              alpha: 'opaque',
            }),
            'sec-gm-pending': { status: 'pending', retryAt: Date.now() + 3000, facts: null },
          }
        )
      );
      try {
        expect(
          await h.deliver(
            { w: '1920', range: 'inherit', gamut: 'inherit', depth: 'preserve' },
            { bytes: false }
          )
        ).toMatchObject({ kind: 'metadata-pending' });
      } finally {
        await h.runtime.dispose();
      }
    });

    it('returns metadata-pending for a pending HDR secondary targeting range=hdr with hdrResize', async () => {
      const h = harness(
        asset(
          [
            jpg('def-sdr', 1280, 720),
            source('sec-hdr-pending', {
              width: 3840,
              height: 2160,
              mimeType: 'image/avif',
              model: 'hdr-avif',
            }),
          ],
          'def-sdr',
          {
            'def-sdr': inspected(sdr8),
            'sec-hdr-pending': { status: 'pending', retryAt: Date.now() + 3000, facts: null },
          }
        ),
        { qualification: controlledQualification({ hdrResize: true }) }
      );
      try {
        expect(
          await h.deliver(
            { w: '1920', range: 'hdr', format: 'avif', gamut: 'inherit' },
            { bytes: false }
          )
        ).toMatchObject({ kind: 'metadata-pending' });
      } finally {
        await h.runtime.dispose();
      }
    });

    it('returns metadata-pending for a pending animated secondary targeting animated-capable GIF under motion=inherit', async () => {
      const h = harness(
        asset(
          [
            jpg('def-static', 1280, 720),
            source('sec-anim-pending', {
              width: 3840,
              height: 2160,
              mimeType: 'image/webp',
              model: 'animated-sdr-webp',
              animation: { frames: 6, loop: 0, delaysMs: [100, 100, 100, 100, 100, 100] },
            }),
          ],
          'def-static',
          {
            'def-static': inspected(sdr8),
            'sec-anim-pending': { status: 'pending', retryAt: Date.now() + 3000, facts: null },
          }
        ),
        { qualification: controlledQualification({ formatConvert: true }) }
      );
      try {
        expect(
          await h.deliver(
            { w: '1920', format: 'gif', motion: 'inherit', gamut: 'inherit' },
            { bytes: false }
          )
        ).toMatchObject({ kind: 'metadata-pending' });
      } finally {
        await h.runtime.dispose();
      }
    });

    it('returns metadata-pending for a pending SDR secondary targeting GIF under range=preserve against an inspected SDR Default', async () => {
      const h = harness(
        asset([jpg('def-sdr', 1280, 720), jpg('sec-sdr-pending', 3840, 2160)], 'def-sdr', {
          'def-sdr': inspected(sdr8),
          'sec-sdr-pending': { status: 'pending', retryAt: Date.now() + 3000, facts: null },
        }),
        { qualification: controlledQualification({ formatConvert: true }) }
      );
      try {
        expect(
          await h.deliver(
            { w: '1920', format: 'gif', range: 'preserve', gamut: 'inherit' },
            { bytes: false }
          )
        ).toMatchObject({ kind: 'metadata-pending' });
      } finally {
        await h.runtime.dispose();
      }
    });

    it('returns metadata-pending for an exact-geometry pending GIF secondary under depth=preserve against an 8-bit PNG Default', async () => {
      const h = harness(
        asset(
          [
            png('def-8', 1280, 720),
            source('sec-gif-pending', {
              width: 1920,
              height: 1080,
              mimeType: 'image/gif',
              model: 'sdr-gif',
            }),
          ],
          'def-8',
          {
            'def-8': inspected(sdr8),
            'sec-gif-pending': { status: 'pending', retryAt: Date.now() + 3000, facts: null },
          }
        )
      );
      try {
        expect(
          await h.deliver({ w: '1920', format: 'gif', depth: 'preserve' }, { bytes: false })
        ).toMatchObject({ kind: 'metadata-pending' });
      } finally {
        await h.runtime.dispose();
      }
    });

    it('returns unsupported rather than metadata-pending for an exact-geometry inspected gain-map secondary under range=inherit and depth=preserve against a pending SDR Default', async () => {
      const h = harness(
        asset(
          [
            jpg('def-sdr-pending', 1280, 720),
            source('sec-gm', {
              width: 1920,
              height: 1080,
              mimeType: 'image/jpeg',
              model: 'gain-map-jpeg',
            }),
          ],
          'def-sdr-pending',
          {
            'def-sdr-pending': { status: 'pending', retryAt: Date.now() + 3000, facts: null },
            'sec-gm': inspected({
              range: 'hdr',
              gamut: 'p3',
              depth: { kind: 'gain-map', baseBits: 8, mapBits: 8 },
              alpha: 'opaque',
            }),
          }
        )
      );
      try {
        expect(
          await h.deliver(
            { w: '1920', range: 'inherit', gamut: 'inherit', depth: 'preserve' },
            { bytes: false }
          )
        ).toEqual({ kind: 'unsupported' });
      } finally {
        await h.runtime.dispose();
      }
    });

    it('returns unsupported rather than metadata-pending for an inspected gain-map transform secondary under range=inherit and depth=preserve against a pending SDR Default', async () => {
      const h = harness(
        asset(
          [
            jpg('def-sdr-pending', 1280, 720),
            source('sec-gm', {
              width: 3840,
              height: 2160,
              mimeType: 'image/jpeg',
              model: 'gain-map-jpeg',
            }),
          ],
          'def-sdr-pending',
          {
            'def-sdr-pending': { status: 'pending', retryAt: Date.now() + 3000, facts: null },
            'sec-gm': inspected({
              range: 'hdr',
              gamut: 'p3',
              depth: { kind: 'gain-map', baseBits: 8, mapBits: 8 },
              alpha: 'opaque',
            }),
          }
        ),
        { qualification: controlledQualification({ hdrResize: true }) }
      );
      try {
        expect(
          await h.deliver(
            { w: '1920', range: 'inherit', gamut: 'inherit', depth: 'preserve' },
            { bytes: false }
          )
        ).toEqual({ kind: 'unsupported' });
      } finally {
        await h.runtime.dispose();
      }
    });

    it('returns metadata-pending for an inspected gain-map secondary with embeddedSdrBase under range=preserve and depth=preserve against a pending SDR Default', async () => {
      const h = harness(
        asset(
          [
            jpg('def-sdr-pending', 1280, 720),
            source('sec-gm', {
              width: 3840,
              height: 2160,
              mimeType: 'image/jpeg',
              model: 'gain-map-jpeg',
            }),
          ],
          'def-sdr-pending',
          {
            'def-sdr-pending': { status: 'pending', retryAt: Date.now() + 3000, facts: null },
            'sec-gm': inspected({
              range: 'hdr',
              gamut: 'p3',
              depth: { kind: 'gain-map', baseBits: 8, mapBits: 8 },
              alpha: 'opaque',
            }),
          }
        ),
        { qualification: controlledQualification({ embeddedSdrBase: true }) }
      );
      try {
        expect(
          await h.deliver(
            { w: '1920', range: 'preserve', gamut: 'inherit', depth: 'preserve' },
            { bytes: false }
          )
        ).toMatchObject({ kind: 'metadata-pending' });
      } finally {
        await h.runtime.dispose();
      }
    });

    it('returns unsupported rather than metadata-pending for a pending 8-bit-only WebP transform secondary under depth=preserve against an inspected 16-bit PNG Default', async () => {
      const h = harness(
        asset(
          [
            png('def-16', 1280, 720),
            source('sec-webp-pending', {
              width: 3840,
              height: 2160,
              mimeType: 'image/webp',
              model: 'sdr-webp',
            }),
          ],
          'def-16',
          {
            'def-16': inspected({ ...sdr8, depth: { kind: 'single', bits: 16 } }),
            'sec-webp-pending': { status: 'pending', retryAt: Date.now() + 3000, facts: null },
          }
        ),
        { qualification: controlledQualification({ formatConvert: true, depthConvert: true }) }
      );
      try {
        expect(
          await h.deliver({ w: '1920', format: 'png', depth: 'preserve' }, { bytes: false })
        ).toEqual({ kind: 'unsupported' });
      } finally {
        await h.runtime.dispose();
      }
    });

    it('waits for a pending WebP Default under depth=preserve because an exact-geometry 16-bit PNG secondary can quantize to its depth', async () => {
      const h = harness(
        asset(
          [
            source('def-webp-pending', {
              width: 1280,
              height: 720,
              mimeType: 'image/webp',
              model: 'sdr-webp',
            }),
            png('sec-16', 1920, 1080),
          ],
          'def-webp-pending',
          {
            'def-webp-pending': { status: 'pending', retryAt: Date.now() + 3000, facts: null },
            'sec-16': inspected({ ...sdr8, depth: { kind: 'single', bits: 16 } }),
          }
        )
      );
      try {
        expect(
          await h.deliver({ w: '1920', format: 'png', depth: 'preserve' }, { bytes: false })
        ).toMatchObject({ kind: 'metadata-pending' });
      } finally {
        await h.runtime.dispose();
      }
    });

    it('waits for a pending WebP Default under depth=preserve because a 16-bit PNG resize can quantize to its depth', async () => {
      const h = harness(
        asset(
          [
            source('def-webp-pending', {
              width: 1280,
              height: 720,
              mimeType: 'image/webp',
              model: 'sdr-webp',
            }),
            png('sec-16', 3840, 2160),
          ],
          'def-webp-pending',
          {
            'def-webp-pending': { status: 'pending', retryAt: Date.now() + 3000, facts: null },
            'sec-16': inspected({ ...sdr8, depth: { kind: 'single', bits: 16 } }),
          }
        )
      );
      try {
        expect(
          await h.deliver({ w: '1920', format: 'png', depth: 'preserve' }, { bytes: false })
        ).toMatchObject({ kind: 'metadata-pending' });
      } finally {
        await h.runtime.dispose();
      }
    });

    it('returns metadata-pending for an inspected 16-bit PNG resize under depth=preserve against a pending WebP Default when depthConvert is qualified', async () => {
      const h = harness(
        asset(
          [
            source('def-webp-pending', {
              width: 1280,
              height: 720,
              mimeType: 'image/webp',
              model: 'sdr-webp',
            }),
            png('sec-16', 3840, 2160),
          ],
          'def-webp-pending',
          {
            'def-webp-pending': { status: 'pending', retryAt: Date.now() + 3000, facts: null },
            'sec-16': inspected({ ...sdr8, depth: { kind: 'single', bits: 16 } }),
          }
        ),
        { qualification: controlledQualification({ depthConvert: true }) }
      );
      try {
        expect(
          await h.deliver({ w: '1920', format: 'png', depth: 'preserve' }, { bytes: false })
        ).toMatchObject({ kind: 'metadata-pending' });
      } finally {
        await h.runtime.dispose();
      }
    });

    it('returns metadata-pending for an inspected 16-bit PNG resize under depth=preserve against a pending PNG Default under defaultRenditionQualification', async () => {
      const h = harness(
        asset([png('def-png-pending', 1280, 720), png('sec-16', 3840, 2160)], 'def-png-pending', {
          'def-png-pending': { status: 'pending', retryAt: Date.now() + 3000, facts: null },
          'sec-16': inspected({ ...sdr8, depth: { kind: 'single', bits: 16 } }),
        })
      );
      try {
        expect(
          await h.deliver({ w: '1920', format: 'png', depth: 'preserve' }, { bytes: false })
        ).toMatchObject({ kind: 'metadata-pending' });
      } finally {
        await h.runtime.dispose();
      }
    });
  });

  describe('explicit fit modes and padding', () => {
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
    const jpeg = (sourceId: string, width: number, height: number) =>
      source(sourceId, {
        model: 'sdr-jpeg',
        mimeType: 'image/jpeg',
        width,
        height,
        hasAlpha: false,
      });
    const png = (sourceId: string, width: number, height: number, hasAlpha = false) =>
      source(sourceId, {
        model: 'sdr-png',
        mimeType: 'image/png',
        width,
        height,
        hasAlpha,
      });

    it.each([
      [
        'inside on 3:2 -> 1920x1080 produces 1620x1080 without padding',
        jpeg('d', 3000, 2000),
        { w: '1920', h: '1080', fit: 'inside' },
        {
          width: 1620,
          height: 1080,
          framing: 'proportional',
          contentWidth: 1620,
          contentHeight: 1080,
        },
      ],
      [
        'inside accepts 1-px correction (3840x2158 -> 1920x1080)',
        jpeg('d', 3840, 2158),
        { w: '1920', h: '1080', fit: 'inside' },
        {
          width: 1920,
          height: 1080,
          framing: 'proportional',
          contentWidth: 1920,
          contentHeight: 1080,
        },
      ],
      [
        'inside with taller height bound scales without enlarging (2000x1000 -> 1000x1500 = 1000x500)',
        jpeg('d', 2000, 1000),
        { w: '1000', h: '1500', fit: 'inside' },
        {
          width: 1000,
          height: 500,
          framing: 'proportional',
          contentWidth: 1000,
          contentHeight: 500,
        },
      ],
      [
        'contain on 3:2 -> 1920x1080 defaults to opaque black centered padding',
        jpeg('d', 3000, 2000),
        { w: '1920', h: '1080', fit: 'contain' },
        {
          width: 1920,
          height: 1080,
          framing: 'contain',
          contentWidth: 1620,
          contentHeight: 1080,
          padding: '#000000',
        },
      ],
      [
        'contain passes normalized explicit sRGB color padding',
        jpeg('d', 3000, 2000),
        { w: '1920', h: '1080', fit: 'contain', padding: 'rgb(255,136,0)' },
        {
          width: 1920,
          height: 1080,
          framing: 'contain',
          contentWidth: 1620,
          contentHeight: 1080,
          padding: '#ff8800',
        },
      ],
      [
        'contain accepts 1-px correction without adding padding (3840x2158 -> 1920x1080)',
        jpeg('d', 3840, 2158),
        { w: '1920', h: '1080', fit: 'contain', padding: '#ff0000' },
        {
          width: 1920,
          height: 1080,
          framing: 'proportional',
          contentWidth: 1920,
          contentHeight: 1080,
        },
      ],
      [
        'contain pads when 2 pixels beyond proportional (3840x2156 -> 1920x1080)',
        jpeg('d', 3840, 2156),
        { w: '1920', h: '1080', fit: 'contain' },
        {
          width: 1920,
          height: 1080,
          framing: 'contain',
          contentWidth: 1920,
          contentHeight: 1078,
          padding: '#000000',
        },
      ],
      [
        'cover on 3:2 -> 1920x1080 center-crops to exact canvas',
        jpeg('d', 3000, 2000),
        { w: '1920', h: '1080', fit: 'cover' },
        { width: 1920, height: 1080, framing: 'cover', contentWidth: 1920, contentHeight: 1080 },
      ],
      [
        'cover on extreme ratio 4000x1000 -> 1x1 succeeds without zero derived dimension',
        jpeg('d', 4000, 1000),
        { w: '1', h: '1', fit: 'cover' },
        { width: 1, height: 1, framing: 'cover', contentWidth: 1, contentHeight: 1 },
      ],
      [
        'fill on 3:2 -> 1920x1080 stretches explicitly',
        jpeg('d', 3000, 2000),
        { w: '1920', h: '1080', fit: 'fill' },
        { width: 1920, height: 1080, framing: 'fill', contentWidth: 1920, contentHeight: 1080 },
      ],
      [
        'single-axis resize with explicit fit derives proportional height',
        jpeg('d', 3840, 2160),
        { w: '1920', fit: 'cover' },
        {
          width: 1920,
          height: 1080,
          framing: 'proportional',
          contentWidth: 1920,
          contentHeight: 1080,
        },
      ],
    ])('plans %s', async (_name, src, query, expectedJob) => {
      const h = harness(asset([src], src.sourceId, { [src.sourceId]: inspected() }));
      try {
        const outcome = await h.deliver(query, { bytes: true });
        if (outcome.kind !== 'rendition')
          throw new Error(`Expected rendition, got ${outcome.kind}`);
        expect(h.resizeJobs).toHaveLength(1);
        expect(h.resizeJobs[0]).toMatchObject(expectedJob);
        if (!('padding' in expectedJob)) expect(h.resizeJobs[0]?.padding).toBeUndefined();
        await h.runtime.runPromise(outcome.body?.close() ?? Effect.void);
      } finally {
        await h.runtime.dispose();
      }
    });

    it('treats fit=inside matching native dimensions as an exact no-op without enlargement (1920x1079 -> 1920x1080)', async () => {
      const src = jpeg('d', 1920, 1079);
      const h = harness(asset([src], 'd', { d: inspected() }));
      try {
        const outcome = await h.deliver({ w: '1920', h: '1080', fit: 'inside' }, { bytes: true });
        expect(outcome.kind).toBe('rendition');
        expect(h.reads).toEqual(['d']);
        expect(h.resizeJobs).toEqual([]);
        if (outcome.kind === 'rendition')
          await h.runtime.runPromise(outcome.body?.close() ?? Effect.void);
      } finally {
        await h.runtime.dispose();
      }
    });

    it.each([
      [
        'contain canvas exceeding Source on both axes (640x480 -> 1920x1080)',
        jpeg('d', 640, 480),
        { w: '1920', h: '1080', fit: 'contain' },
      ],
      [
        'contain canvas exceeding Source on one axis (2000x1000 -> 1000x1500)',
        jpeg('d', 2000, 1000),
        { w: '1000', h: '1500', fit: 'contain' },
      ],
      [
        'contain canvas 1px taller than Source (1920x1079 -> 1920x1080)',
        jpeg('d', 1920, 1079),
        { w: '1920', h: '1080', fit: 'contain' },
      ],
      [
        'cover enlarging Source (1920x1079 -> 1920x1080)',
        jpeg('d', 1920, 1079),
        { w: '1920', h: '1080', fit: 'cover' },
      ],
      [
        'fill enlarging Source (1920x1079 -> 1920x1080)',
        jpeg('d', 1920, 1079),
        { w: '1920', h: '1080', fit: 'fill' },
      ],
      [
        'inside enlarging Source (1280x720 -> 1920x1080)',
        jpeg('d', 1280, 720),
        { w: '1920', h: '1080', fit: 'inside' },
      ],
      [
        'inside with derived zero dimension (4000x1000 -> 1x1)',
        jpeg('d', 4000, 1000),
        { w: '1', h: '1', fit: 'inside' },
      ],
      [
        'contain with derived zero content (4000x1000 -> 1x1)',
        jpeg('d', 4000, 1000),
        { w: '1', h: '1', fit: 'contain' },
      ],
      [
        'transparent padding on JPEG',
        jpeg('d', 3000, 2000),
        { w: '1920', h: '1080', fit: 'contain', padding: 'transparent' },
      ],
      [
        'transparent padding on JPEG even with transparency=coerce',
        jpeg('d', 3000, 2000),
        { w: '1920', h: '1080', fit: 'contain', padding: 'transparent', transparency: 'coerce' },
      ],
      [
        'transparent padding on JPEG exact dimensions even with transparency=coerce',
        jpeg('d', 1920, 1080),
        { w: '1920', h: '1080', fit: 'contain', padding: 'transparent', transparency: 'coerce' },
      ],
    ])('rejects %s as unsupported', async (_name, src, query) => {
      const h = harness(asset([src], src.sourceId, { [src.sourceId]: inspected() }));
      try {
        expect(await h.deliver(query, { bytes: true })).toEqual({ kind: 'unsupported' });
        expect(h.resizeJobs).toEqual([]);
      } finally {
        await h.runtime.dispose();
      }
    });

    it.each([
      ['#ff8800', 'rec2020'],
      ['#808080', 'rec2020'],
      ['#FF8800', 'rec2020'],
      ['rgb(255,136,0)', 'rec2020'],
    ] as const)(
      'rejects colored contain padding %s for a %s output whose transfer is not known to be sRGB',
      async (padding, gamut) => {
        const src = jpeg('d', 3000, 2000);
        const h = harness(asset([src], 'd', { d: inspected({ ...sdr8, gamut }) }));
        try {
          const outcome = await h.deliver(
            { w: '1920', h: '1080', fit: 'contain', padding },
            { bytes: true }
          );
          expect(outcome).toEqual({ kind: 'unsupported' });
          expect(h.resizeJobs).toEqual([]);
        } finally {
          await h.runtime.dispose();
        }
      }
    );

    it.each([
      ['#000000', 'rec2020', '#000000', 'opaque', false],
      ['#ffffff', 'rec2020', '#ffffff', 'opaque', false],
      ['rgb(255,255,255)', 'rec2020', '#ffffff', 'opaque', false],
      ['transparent', 'rec2020', 'transparent', 'binary', true],
      ['#ff8800', 'p3', '#ff8800', 'opaque', false],
      ['#ff8800', 'srgb', '#ff8800', 'opaque', false],
    ] as const)(
      'qualifies contain padding %s for a %s output',
      async (padding, gamut, jobPadding, alpha, alphaFormat) => {
        const src = alphaFormat ? png('d', 3000, 2000) : jpeg('d', 3000, 2000);
        const h = harness(asset([src], 'd', { d: inspected({ ...sdr8, gamut }) }));
        try {
          const outcome = await h.deliver(
            { w: '1920', h: '1080', fit: 'contain', padding },
            { bytes: true }
          );
          if (outcome.kind !== 'rendition')
            throw new Error(`Expected rendition, got ${outcome.kind}`);
          expect(h.resizeJobs).toHaveLength(1);
          expect(h.resizeJobs[0]).toMatchObject({
            framing: 'contain',
            gamut,
            padding: jobPadding,
            alpha,
          });
          await h.runtime.runPromise(outcome.body?.close() ?? Effect.void);
        } finally {
          await h.runtime.dispose();
        }
      }
    );

    it.each([
      ['rec2020', 'unsupported'],
      ['p3', 'metadata-pending'],
    ] as const)(
      'treats colored contain padding with an explicit %s gamut on an uninspected Source as %s',
      async (gamut, expected) => {
        const src = jpeg('d', 3000, 2000);
        const h = harness(
          asset([src], 'd', { d: { status: 'pending', retryAt: Date.now() + 2000, facts: null } })
        );
        try {
          const outcome = await h.deliver(
            { w: '1920', h: '1080', fit: 'contain', padding: '#ff8800', gamut },
            { bytes: true }
          );
          expect(outcome.kind).toBe(expected);
          expect(h.resizeJobs).toEqual([]);
        } finally {
          await h.runtime.dispose();
        }
      }
    );

    it.each([
      ['an inspected', 'inspected'],
      ['a pending', 'pending'],
    ] as const)(
      'processes a same-ratio Rec. 2020 downscale with unused colored contain padding like the unpadded request for %s Source',
      async (_name, state) => {
        const src = jpeg('d', 3840, 2160);
        const rec2020 = inspected({ ...sdr8, gamut: 'rec2020' });
        const pending: SourceInspection = {
          status: 'pending',
          retryAt: Date.now() + 2000,
          facts: null,
        };
        const deliver = async (query: Record<string, string>) => {
          const h = harness(asset([src], 'd', { d: state === 'inspected' ? rec2020 : pending }));
          try {
            const outcome = await h.deliver(query, { bytes: true });
            if (outcome.kind === 'rendition')
              await h.runtime.runPromise(outcome.body?.close() ?? Effect.void);
            return { kind: outcome.kind, jobs: h.resizeJobs };
          } finally {
            await h.runtime.dispose();
          }
        };
        const padded = await deliver({
          w: '1920',
          h: '1080',
          fit: 'contain',
          padding: '#ff8800',
          gamut: 'rec2020',
        });
        const unpadded = await deliver({ w: '1920', h: '1080', gamut: 'rec2020' });
        expect(padded.kind).toBe(state === 'inspected' ? 'rendition' : 'metadata-pending');
        expect(padded.kind).toBe(unpadded.kind);
        if (state === 'inspected') {
          expect(padded.jobs).toHaveLength(1);
          expect(padded.jobs[0]).toMatchObject({
            width: 1920,
            height: 1080,
            framing: 'proportional',
            gamut: 'rec2020',
          });
          expect(padded.jobs[0]?.padding).toBeUndefined();
          const { readExpiresAt: _a, ...paddedJob } = padded.jobs[0] ?? { readExpiresAt: 0 };
          const { readExpiresAt: _b, ...unpaddedJob } = unpadded.jobs[0] ?? { readExpiresAt: 0 };
          expect(paddedJob).toEqual(unpaddedJob);
        }
      }
    );

    it('serves exact Rec. 2020 Source bytes for colored contain padding that needs no processing', async () => {
      const src = jpeg('d', 1920, 1080);
      const h = harness(asset([src], 'd', { d: inspected({ ...sdr8, gamut: 'rec2020' }) }));
      try {
        const outcome = await h.deliver(
          { w: '1920', h: '1080', fit: 'contain', padding: '#ff8800' },
          { bytes: true }
        );
        if (outcome.kind !== 'rendition')
          throw new Error(`Expected rendition, got ${outcome.kind}`);
        expect(h.reads).toEqual(['d']);
        expect(h.resizeJobs).toEqual([]);
        await h.runtime.runPromise(outcome.body?.close() ?? Effect.void);
      } finally {
        await h.runtime.dispose();
      }
    });

    it('rejects colored contain padding preserving a Rec. 2020 Default without waiting for other Sources', async () => {
      const def = jpeg('def', 3000, 2000);
      const other = jpeg('other', 3000, 2000);
      const h = harness(
        asset([def, other], 'def', {
          def: inspected({ ...sdr8, gamut: 'rec2020' }),
          other: { status: 'pending', retryAt: Date.now() + 2000, facts: null },
        })
      );
      try {
        const outcome = await h.deliver(
          { w: '1920', h: '1080', fit: 'contain', padding: '#ff8800', gamut: 'preserve' },
          { bytes: true }
        );
        expect(outcome).toEqual({ kind: 'unsupported' });
        expect(h.resizeJobs).toEqual([]);
      } finally {
        await h.runtime.dispose();
      }
    });

    it('selects an sRGB Source for colored contain padding when the Rec. 2020 Default cannot encode it', async () => {
      const def = jpeg('def', 3000, 2000);
      const srgb = jpeg('srgb', 3000, 2000);
      const h = harness(
        asset([def, srgb], 'def', {
          def: inspected({ ...sdr8, gamut: 'rec2020' }),
          srgb: inspected(),
        })
      );
      try {
        const outcome = await h.deliver(
          { w: '1920', h: '1080', fit: 'contain', padding: '#ff8800', gamut: 'inherit' },
          { bytes: true }
        );
        if (outcome.kind !== 'rendition')
          throw new Error(`Expected rendition, got ${outcome.kind}`);
        expect(h.resizeJobs).toHaveLength(1);
        expect(h.resizeJobs[0]).toMatchObject({
          sourceId: 'srgb',
          framing: 'contain',
          gamut: 'srgb',
          padding: '#ff8800',
        });
        await h.runtime.runPromise(outcome.body?.close() ?? Effect.void);
      } finally {
        await h.runtime.dispose();
      }
    });

    it('preserves Source fractional alpha with black contain padding and introduces binary alpha for opaque PNG/WebP with transparent padding', async () => {
      const alphaPng = png('alpha', 3000, 2000, true);
      const hAlpha = harness(
        asset([alphaPng], 'alpha', { alpha: inspected({ ...sdr8, alpha: 'fractional' }) })
      );
      try {
        const out = await hAlpha.deliver({ w: '1920', h: '1080', fit: 'contain' }, { bytes: true });
        expect(out.kind).toBe('rendition');
        expect(hAlpha.resizeJobs[0]).toMatchObject({
          framing: 'contain',
          padding: '#000000',
          alpha: 'fractional',
        });
        if (out.kind === 'rendition')
          await hAlpha.runtime.runPromise(out.body?.close() ?? Effect.void);
      } finally {
        await hAlpha.runtime.dispose();
      }

      for (const transparency of ['preserve', 'inherit', 'coerce', '#ffffff']) {
        const opaquePng = png('opq', 3000, 2000, false);
        const hOpq = harness(asset([opaquePng], 'opq', { opq: inspected() }));
        try {
          const out = await hOpq.deliver(
            { w: '1920', h: '1080', fit: 'contain', padding: 'transparent', transparency },
            { bytes: true }
          );
          expect(out.kind).toBe('rendition');
          expect(hOpq.resizeJobs[0]).toMatchObject({
            framing: 'contain',
            padding: 'transparent',
            alpha: 'binary',
          });
          if (out.kind === 'rendition')
            await hOpq.runtime.runPromise(out.body?.close() ?? Effect.void);
        } finally {
          await hOpq.runtime.dispose();
        }
      }
    });

    it('keeps unused contain transparent padding opaque on same-ratio downscale and exact no-op on native dimensions', async () => {
      const opaquePng = png('opq', 3840, 2160, false);
      const h = harness(asset([opaquePng], 'opq', { opq: inspected() }));
      try {
        const exact = await h.deliver(
          { w: '3840', h: '2160', fit: 'contain', padding: 'transparent' },
          { bytes: true }
        );
        expect(exact.kind).toBe('rendition');
        expect(h.reads).toEqual(['opq']);
        expect(h.resizeJobs).toEqual([]);
        if (exact.kind === 'rendition')
          await h.runtime.runPromise(exact.body?.close() ?? Effect.void);

        const down = await h.deliver(
          { w: '1920', h: '1080', fit: 'contain', padding: 'transparent' },
          { bytes: true }
        );
        expect(down.kind).toBe('rendition');
        expect(h.resizeJobs).toHaveLength(1);
        expect(h.resizeJobs[0]).toMatchObject({
          framing: 'proportional',
          alpha: 'opaque',
        });
        expect(h.resizeJobs[0]?.padding).toBeUndefined();
        if (down.kind === 'rendition')
          await h.runtime.runPromise(down.body?.close() ?? Effect.void);
      } finally {
        await h.runtime.dispose();
      }
    });

    it('allows cover cropping transparent margins into an opaque output while rejecting flattened alpha on contain', async () => {
      const alphaPng = png('alpha', 3000, 2000, true);
      const opaqueOutput = (job: RenditionProcessingJob) =>
        Effect.succeed({
          kind: 'processed' as const,
          facts: {
            width: job.width,
            height: job.height,
            format: job.format,
            mimeType: job.mimeType,
            byteLength: 4,
            digest: 'b'.repeat(64),
            motion: job.motion,
            range: job.range,
            gamut: job.gamut,
            depth: job.depth,
            alpha: 'opaque' as const,
            orientation: 1,
          },
          bytes: (async function* () {
            yield new Uint8Array([1, 2, 3, 4]);
          })(),
          closed: Effect.void,
          close: () => Effect.void,
        });
      const h = harness(
        asset([alphaPng], 'alpha', { alpha: inspected({ ...sdr8, alpha: 'fractional' }) }),
        { resize: opaqueOutput }
      );
      try {
        const covered = await h.deliver({ w: '1920', h: '1080', fit: 'cover' }, { bytes: true });
        expect(covered.kind).toBe('rendition');
        if (covered.kind === 'rendition')
          await h.runtime.runPromise(covered.body?.close() ?? Effect.void);

        const parsed = normalizeRenditionRequest({ w: '1920', h: '1080', fit: 'contain' });
        if (parsed.kind !== 'valid') throw new Error(parsed.reason);
        const err = await h.runtime.runPromise(
          Sources.use((s) => s.deliver('asset_1', parsed.request, { bytes: true })).pipe(
            Effect.flip
          )
        );
        expect(err).toMatchObject({
          _tag: 'SourceFailure',
          cause: 'invalid-processing-facts',
          persistent: true,
        });
      } finally {
        await h.runtime.dispose();
      }
    });

    it('selects the eligible Source across multi-Source assets and reports accurate pending blockers for fit modes', async () => {
      const small = jpeg('small', 1920, 1080);
      const large = jpeg('large', 3840, 2160);
      const pngSrc = png('png-src', 1920, 1080, false);
      const hMulti = harness(
        asset([small, large, pngSrc], 'small', {
          small: inspected(),
          large: inspected(),
          'png-src': inspected(),
        })
      );
      try {
        // 1200x1200 contain excludes 1920x1080 Sources (canvas height 1200 > 1080), selects 3840x2160.
        const out = await hMulti.deliver(
          { w: '1200', h: '1200', fit: 'contain' },
          { bytes: false }
        );
        expect(out).toMatchObject({ kind: 'rendition', rendition: { sourceId: 'large' } });

        // Transparent padding excludes JPEG Sources, selects PNG under format=inherit.
        const trans = await hMulti.deliver(
          { w: '800', h: '600', fit: 'contain', padding: 'transparent', format: 'inherit' },
          { bytes: false }
        );
        expect(trans).toMatchObject({ kind: 'rendition', rendition: { sourceId: 'png-src' } });
      } finally {
        await hMulti.runtime.dispose();
      }

      // Pending PNG with fit=contain&padding=transparent -> metadata-pending; pending JPEG -> unsupported.
      const hPendingPng = harness(
        asset([png('p', 1920, 1080)], 'p', {
          p: { status: 'pending', retryAt: Date.now() + 2000, facts: null },
        })
      );
      try {
        expect(
          await hPendingPng.deliver(
            { w: '800', h: '600', fit: 'contain', padding: 'transparent' },
            { bytes: false }
          )
        ).toMatchObject({ kind: 'metadata-pending' });
      } finally {
        await hPendingPng.runtime.dispose();
      }

      const hPendingJpg = harness(
        asset([jpeg('j', 1920, 1080)], 'j', {
          j: { status: 'pending', retryAt: Date.now() + 2000, facts: null },
        })
      );
      try {
        expect(
          await hPendingJpg.deliver(
            { w: '800', h: '600', fit: 'contain', padding: 'transparent', transparency: 'coerce' },
            { bytes: false }
          )
        ).toEqual({ kind: 'unsupported' });
        expect(
          await hPendingJpg.deliver({ w: '1920', h: '1200', fit: 'contain' }, { bytes: false })
        ).toEqual({ kind: 'unsupported' });
      } finally {
        await hPendingJpg.runtime.dispose();
      }
    });
  });

  describe('qualified format and color conversions (#935)', () => {
    const sdr = (facts: Partial<SupplementaryFacts> = {}): SourceInspection => ({
      status: 'inspected',
      facts: {
        range: 'sdr',
        gamut: 'srgb',
        depth: { kind: 'single', bits: 8 },
        alpha: 'opaque',
        ...facts,
      },
    });
    const jpeg = (sourceId: string, width = 1920, height = 1080) =>
      source(sourceId, { model: 'sdr-jpeg', mimeType: 'image/jpeg', width, height });
    const png = (sourceId: string, hasAlpha: boolean, width = 1920, height = 1080) =>
      source(sourceId, { model: 'sdr-png', mimeType: 'image/png', width, height, hasAlpha });

    async function job(
      sources: AcceptedSource[],
      inspections: Readonly<Record<string, SourceInspection>>,
      query: Record<string, string>
    ) {
      const h = harness(asset(sources, sources[0]?.sourceId ?? null, inspections));
      try {
        const outcome = await h.deliver(query, { bytes: true });
        if (outcome.kind !== 'rendition') return outcome.kind;
        await h.runtime.runPromise(outcome.body?.close() ?? Effect.void);
        expect(outcome.rendition).toMatchObject({
          extension: h.resizeJobs[0]?.format,
          mimeType: h.resizeJobs[0]?.mimeType,
        });
        return h.resizeJobs[0];
      } finally {
        await h.runtime.dispose();
      }
    }

    it.each(['png', 'webp', 'avif', 'gif'] as const)(
      'converts an sRGB JPEG to %s at its native geometry',
      async (format) => {
        expect(await job([jpeg('d')], { d: sdr() }, { format })).toMatchObject({
          sourceId: 'd',
          path: 'convert',
          format,
          mimeType: `image/${format}`,
          width: 1920,
          height: 1080,
          gamut: 'srgb',
          depth: { kind: 'single', bits: 8 },
          alpha: 'opaque',
          gamutOperation: 'keep',
          alphaOperation: { kind: 'keep' },
        });
      }
    );

    it('serves the exact Source for jpg instead of re-encoding it', async () => {
      const h = harness(asset([jpeg('d')], 'd', { d: sdr() }));
      try {
        expect(await h.deliver({ format: 'jpg' }, { bytes: false })).toMatchObject({
          kind: 'rendition',
          rendition: { sourceId: 'd', extension: 'jpg', validator: expect.any(String) },
        });
        expect(h.resizeJobs).toEqual([]);
      } finally {
        await h.runtime.dispose();
      }
    });

    it.each([
      ['omitted depth keeps 16 bits for PNG', { w: '960' }, 'png', 16],
      ['omitted depth encodes 8 bits for WebP', { w: '960', format: 'webp' }, 'webp', 8],
      ['explicit 8 quantizes PNG', { w: '960', depth: '8' }, 'png', 8],
      ['depth=preserve keeps 16 bits for PNG', { w: '960', depth: 'preserve' }, 'png', 16],
    ] as const)('distinguishes depth: %s', async (_name, query, format, bits) => {
      expect(
        await job([png('d', false)], { d: sdr({ depth: { kind: 'single', bits: 16 } }) }, query)
      ).toMatchObject({ format, depth: { kind: 'single', bits } });
    });

    it.each([
      [
        'depth=preserve for a WebP output of a 16-bit Default',
        { format: 'webp', depth: 'preserve' },
      ],
      [
        'depth=preserve for an AVIF output of a 16-bit Default',
        { format: 'avif', depth: 'preserve' },
      ],
      ['an explicit 16-bit JPEG', { format: 'jpg', depth: '16' }],
      ['an explicit 10-bit AVIF', { format: 'avif', depth: '10' }],
      ['an explicit 12-bit PNG', { depth: '12' }],
    ])('rejects %s as unsupported', async (_name, query) => {
      expect(
        await job(
          [png('d', false)],
          { d: sdr({ depth: { kind: 'single', bits: 16 } }) },
          { w: '960', ...query }
        )
      ).toBe('unsupported');
    });

    it('encodes an explicit 16-bit PNG from an 8-bit Source without inventing a gamut change', async () => {
      expect(await job([jpeg('d')], { d: sdr() }, { format: 'png', depth: '16' })).toMatchObject({
        format: 'png',
        gamut: 'srgb',
        depth: { kind: 'single', bits: 16 },
        gamutOperation: 'keep',
      });
    });

    it.each([
      ['sRGB to Display-P3', 'srgb', { gamut: 'p3' }, 'p3', 'convert'],
      ['Display-P3 to explicit sRGB', 'p3', { gamut: 'srgb' }, 'srgb', 'convert'],
      ['Rec. 2020 kept for WebP', 'rec2020', { format: 'webp' }, 'rec2020', 'keep'],
      [
        'Display-P3 GIF narrowed explicitly',
        'p3',
        { format: 'gif', gamut: 'srgb' },
        'srgb',
        'convert',
      ],
      [
        'SDR range with explicit Display-P3',
        'srgb',
        { range: 'sdr', gamut: 'p3' },
        'p3',
        'convert',
      ],
    ] as const)('qualifies %s', async (_name, sourceGamut, query, gamut, gamutOperation) => {
      expect(
        await job([jpeg('d')], { d: sdr({ gamut: sourceGamut }) }, { w: '960', ...query })
      ).toMatchObject({ gamut, gamutOperation, range: 'sdr' });
    });

    it.each([
      ['Display-P3 to Rec. 2020', 'p3', { gamut: 'rec2020' }],
      ['Rec. 2020 to Display-P3', 'rec2020', { gamut: 'p3' }],
      ['Rec. 2020 to sRGB', 'rec2020', { gamut: 'srgb' }],
      ['a Rec. 2020 GIF', 'rec2020', { format: 'gif' }],
      ['sRGB to Rec. 2020', 'srgb', { gamut: 'rec2020' }],
      ['a preserved Display-P3 GIF', 'p3', { format: 'gif' }],
      ['HDR from an SDR Source', 'srgb', { range: 'hdr' }],
      ['HDR with explicit sRGB', 'srgb', { range: 'hdr', gamut: 'srgb' }],
    ] as const)('rejects %s as unsupported', async (_name, sourceGamut, query) => {
      expect(
        await job([jpeg('d')], { d: sdr({ gamut: sourceGamut }) }, { w: '960', ...query })
      ).toBe('unsupported');
    });

    it.each([{}, { depth: '8' }] as Record<string, string>[])(
      'rejects a 16-bit Source gamut conversion that the 8-bit working space cannot keep (%o)',
      async (depth) => {
        expect(
          await job(
            [png('d', false)],
            { d: sdr({ depth: { kind: 'single', bits: 16 } }) },
            { w: '960', gamut: 'p3', ...depth }
          )
        ).toBe('unsupported');
      }
    );

    it('preserves the Default format and gamut on a selected larger non-Default Source', async () => {
      expect(
        await job(
          [png('d', false, 1280, 720), jpeg('big', 3840, 2160)],
          { d: sdr({ gamut: 'srgb' }), big: sdr({ gamut: 'p3' }) },
          { w: '1920', format: 'preserve', gamut: 'preserve' }
        )
      ).toMatchObject({
        sourceId: 'big',
        format: 'png',
        gamut: 'srgb',
        gamutOperation: 'convert',
      });
    });

    it('inherits the selected Source format and gamut', async () => {
      expect(
        await job(
          [png('d', false, 1280, 720), jpeg('big', 3840, 2160)],
          { d: sdr(), big: sdr({ gamut: 'p3' }) },
          { w: '1920', format: 'inherit', gamut: 'inherit' }
        )
      ).toMatchObject({
        sourceId: 'big',
        path: 'sdr-resize',
        format: 'jpg',
        gamut: 'p3',
        gamutOperation: 'keep',
      });
    });

    it('never widens a smaller-gamut Source to satisfy a preserved Display-P3 Default', async () => {
      expect(
        await job(
          [jpeg('d', 1280, 720), jpeg('big', 3840, 2160)],
          { d: sdr({ gamut: 'p3' }), big: sdr({ gamut: 'srgb' }) },
          { w: '1920', gamut: 'preserve' }
        )
      ).toBe('unsupported');
    });

    it.each([
      [
        'coerce drops fractional alpha for JPEG',
        'fractional',
        { format: 'jpg', transparency: 'coerce' },
        'opaque',
        { kind: 'drop' },
      ],
      [
        'coerce thresholds fractional alpha for GIF',
        'fractional',
        { format: 'gif', transparency: 'coerce' },
        'binary',
        { kind: 'threshold' },
      ],
      [
        'coerce keeps fractional alpha for AVIF',
        'fractional',
        { format: 'avif', transparency: 'coerce' },
        'fractional',
        { kind: 'keep' },
      ],
      [
        'coerce keeps fractional alpha for WebP',
        'fractional',
        { format: 'webp', transparency: 'coerce' },
        'fractional',
        { kind: 'keep' },
      ],
      [
        'preserve keeps binary alpha in GIF',
        'binary',
        { format: 'gif' },
        'binary',
        { kind: 'threshold' },
      ],
      [
        'inherit keeps binary alpha in GIF',
        'binary',
        { format: 'gif', transparency: 'inherit' },
        'binary',
        { kind: 'threshold' },
      ],
      [
        'an opaque background composites fractional alpha',
        'fractional',
        { transparency: '#ffffff' },
        'opaque',
        { kind: 'composite', color: '#ffffff' },
      ],
      [
        'an opaque background composites binary alpha for JPEG',
        'binary',
        { format: 'jpg', transparency: '#336699' },
        'opaque',
        { kind: 'composite', color: '#336699' },
      ],
      [
        'an opaque background composites fractional alpha for GIF',
        'fractional',
        { format: 'gif', transparency: '#000000' },
        'opaque',
        { kind: 'composite', color: '#000000' },
      ],
    ] as const)('%s', async (_name, sourceAlpha, query, alpha, alphaOperation) => {
      expect(
        await job([png('d', true)], { d: sdr({ alpha: sourceAlpha }) }, { w: '960', ...query })
      ).toMatchObject({ alpha, alphaOperation });
    });

    it.each([
      ['preserved fractional alpha in GIF', 'fractional', { format: 'gif' }],
      [
        'inherited fractional alpha in JPEG',
        'fractional',
        { format: 'jpg', transparency: 'inherit' },
      ],
      ['preserved binary alpha in JPEG', 'binary', { format: 'jpg' }],
      [
        'transparent padding in JPEG even with coerce',
        'opaque',
        {
          w: '960',
          h: '600',
          fit: 'contain',
          padding: 'transparent',
          format: 'jpg',
          transparency: 'coerce',
        },
      ],
    ] as const)('rejects %s as unsupported', async (_name, sourceAlpha, query) => {
      expect(
        await job([png('d', true)], { d: sdr({ alpha: sourceAlpha }) }, { w: '960', ...query })
      ).toBe('unsupported');
    });

    it('rejects an opaque background for a Source format without transparency capability', async () => {
      expect(
        await job([jpeg('d')], { d: sdr() }, { w: '960', format: 'png', transparency: '#ffffff' })
      ).toBe('unsupported');
    });

    it('accepts an opaque background on an already opaque PNG as an exact no-op', async () => {
      const h = harness(asset([png('d', false)], 'd', { d: sdr() }));
      try {
        expect(await h.deliver({ transparency: '#ff8800' }, { bytes: false })).toMatchObject({
          kind: 'rendition',
          rendition: { sourceId: 'd', extension: 'png', validator: expect.any(String) },
        });
        expect(h.resizeJobs).toEqual([]);
      } finally {
        await h.runtime.dispose();
      }
    });

    it('keeps an opaque background on an opaque PNG conversion without compositing', async () => {
      expect(
        await job([png('d', false)], { d: sdr() }, { format: 'webp', transparency: '#ff8800' })
      ).toMatchObject({ alpha: 'opaque', alphaOperation: { kind: 'keep' } });
    });

    it('qualifies chromatic composites only where the output transfer is the sRGB curve', async () => {
      const rec2020 = { d: sdr({ gamut: 'rec2020', alpha: 'fractional' }) };
      expect(await job([png('d', true)], rec2020, { w: '960', transparency: '#ff8800' })).toBe(
        'unsupported'
      );
      expect(
        await job([png('d', true)], rec2020, { w: '960', transparency: '#ffffff' })
      ).toMatchObject({
        gamut: 'rec2020',
        alphaOperation: { kind: 'composite', color: '#ffffff' },
      });
      const p3 = { d: sdr({ gamut: 'p3', alpha: 'fractional' }) };
      expect(
        await job([png('d', true)], p3, { w: '960', transparency: '#ff8800', gamut: 'srgb' })
      ).toMatchObject({
        gamut: 'srgb',
        gamutOperation: 'convert',
        alphaOperation: { kind: 'composite', color: '#ff8800' },
      });
    });

    it('adds binary alpha for transparent padding on a coerced GIF', async () => {
      expect(
        await job(
          [jpeg('d')],
          { d: sdr() },
          {
            w: '960',
            h: '600',
            fit: 'contain',
            padding: 'transparent',
            format: 'gif',
            transparency: 'coerce',
          }
        )
      ).toMatchObject({
        framing: 'contain',
        alpha: 'binary',
        alphaOperation: { kind: 'threshold' },
      });
    });

    it('waits for a pending Default that could convert to the requested format', async () => {
      const h = harness(
        asset([jpeg('d')], 'd', {
          d: { status: 'pending', retryAt: Date.now() + 2000, facts: null },
        })
      );
      try {
        expect(await h.deliver({ format: 'avif' }, { bytes: false })).toMatchObject({
          kind: 'metadata-pending',
        });
        expect(await h.deliver({ format: 'gif', gamut: 'p3' }, { bytes: false })).toEqual({
          kind: 'unsupported',
        });
      } finally {
        await h.runtime.dispose();
      }
    });
  });
  describe('animation and static extraction (#936)', () => {
    const sdr = (facts: Partial<SupplementaryFacts> = {}): SourceInspection => ({
      status: 'inspected',
      facts: {
        range: 'sdr',
        gamut: 'srgb',
        depth: { kind: 'single', bits: 8 },
        alpha: 'opaque',
        ...facts,
      },
    });
    const timing = { frames: 3, loop: 2, delaysMs: [100, 40, 60] };
    const animation = (sourceId: string, facts: Partial<SourceFacts> = {}) =>
      source(sourceId, { model: 'animated-sdr-webp', animation: timing, ...facts });
    const still = (sourceId: string) => source(sourceId, { width: 512, height: 512 });

    function outcome(
      sources: AcceptedSource[],
      inspections: Readonly<Record<string, SourceInspection>>,
      query: Record<string, string>,
      resize?: (
        job: RenditionProcessingJob
      ) => Effect.Effect<RenditionProcessingResult, SourceFailure>
    ) {
      const h = harness(
        asset(sources, sources[0]?.sourceId ?? null, inspections),
        resize ? { resize } : {}
      );
      const run = async () => {
        const parsed = normalizeRenditionRequest(query);
        if (parsed.kind !== 'valid') throw new Error(parsed.reason);
        const exit = await h.runtime.runPromise(
          Sources.use((s) => s.deliver('asset_1', parsed.request, { bytes: true })).pipe(
            Effect.exit
          )
        );
        if (Exit.isSuccess(exit) && exit.value.kind === 'rendition')
          await h.runtime.runPromise(exit.value.body?.close() ?? Effect.void);
        return { exit, job: h.resizeJobs[0] };
      };
      return run().finally(() => h.runtime.dispose());
    }

    async function job(
      sources: AcceptedSource[],
      inspections: Readonly<Record<string, SourceInspection>>,
      query: Record<string, string>
    ) {
      const { exit, job: processed } = await outcome(sources, inspections, query);
      if (Exit.isFailure(exit)) throw new Error('Expected a delivery outcome');
      return exit.value.kind === 'rendition' ? processed : exit.value.kind;
    }

    it.each([
      ['resizes an animation in WebP', { w: '256' }, 'webp', 'sdr-resize'],
      ['converts an animation to GIF', { format: 'gif' }, 'gif', 'convert'],
      ['pads an animation', { w: '256', h: '128', fit: 'contain' }, 'webp', 'sdr-resize'],
      ['crops an animation', { w: '256', h: '128', fit: 'cover' }, 'webp', 'sdr-resize'],
      ['keeps explicit animation', { w: '256', motion: 'animated' }, 'webp', 'sdr-resize'],
      ['converts the gamut of an animation', { gamut: 'p3' }, 'webp', 'convert'],
    ] as const)('%s with its timing', async (_name, query, format, path) => {
      expect(await job([animation('a')], { a: sdr() }, query)).toMatchObject({
        path,
        format,
        motion: 'animated',
        sourceFacts: { animation: timing },
      });
    });

    it('thresholds the binary alpha of an animation converted to GIF', async () => {
      expect(
        await job(
          [animation('a', { hasAlpha: true })],
          { a: sdr({ alpha: 'binary' }) },
          { format: 'gif' }
        )
      ).toMatchObject({
        motion: 'animated',
        alpha: 'binary',
        alphaOperation: { kind: 'threshold' },
      });
    });

    it.each([
      ['the full frame', {}, 512],
      ['a smaller JPEG', { w: '256', format: 'jpg' }, 256],
    ])('extracts the first frame of an animation at %s', async (_name, query, width) => {
      expect(
        await job([animation('a')], { a: sdr() }, { motion: 'static', ...query })
      ).toMatchObject({ path: 'convert', motion: 'static', width });
    });

    it('encodes a static Source as a single-frame GIF', async () => {
      expect(await job([still('s')], { s: sdr() }, { format: 'gif' })).toMatchObject({
        path: 'convert',
        format: 'gif',
        motion: 'static',
      });
    });

    it.each([
      ['GIF for delays it rounds', { delaysMs: [100, 15, 60] }, { format: 'gif' }],
      ['GIF for delays beyond its range', { delaysMs: [100, 655360, 60] }, { format: 'gif' }],
      ['WebP for delays it rewrites', { delaysMs: [100, 10, 60] }, { w: '256' }],
      ['AVIF, which the native encoder writes without animation', {}, { format: 'avif' }],
      ['PNG', {}, { format: 'png', motion: 'animated' }],
      ['JPEG', {}, { format: 'jpg' }],
      ['a Display-P3 GIF', {}, { format: 'gif', gamut: 'p3' }],
    ])('rejects animated %s', async (_name, change, query) => {
      expect(
        await job([animation('a', { animation: { ...timing, ...change } })], { a: sdr() }, query)
      ).toBe('unsupported');
    });

    it('rejects explicit animation from a static Source', async () => {
      expect(await job([still('s')], { s: sdr() }, { format: 'gif', motion: 'animated' })).toBe(
        'unsupported'
      );
    });

    it('rejects an animation whose stored orientation is not upright', async () => {
      expect(await job([animation('a', { orientation: 6 })], { a: sdr() }, { w: '256' })).toBe(
        'unsupported'
      );
    });

    it('serves an animated Source unchanged when no transformation is requested', async () => {
      expect(await job([animation('a')], { a: sdr() }, { format: 'webp' })).toBeUndefined();
    });

    const processed = (facts: Partial<RenditionProcessingFacts>) => (job: RenditionProcessingJob) =>
      Effect.succeed({
        kind: 'processed' as const,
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
          ...facts,
        },
        bytes: (async function* () {
          yield new Uint8Array([1, 2, 3, 4]);
        })(),
        closed: Effect.void,
        close: () => Effect.void,
      });

    it.each([
      ['identical consecutive frames merged', { frames: 2, loop: 2, delaysMs: [140, 60] }],
      ['every frame kept', timing],
    ])('accepts an output timeline with %s', async (_name, output) => {
      const { exit } = await outcome(
        [animation('a')],
        { a: sdr() },
        { w: '256' },
        processed({ animation: output })
      );
      expect(exit).toMatchObject({ _tag: 'Success', value: { kind: 'rendition' } });
    });

    it.each([
      ['a changed delay', { animation: { frames: 3, loop: 2, delaysMs: [100, 50, 60] } }],
      ['a changed loop count', { animation: { ...timing, loop: 0 } }],
      ['a moved boundary', { animation: { frames: 2, loop: 2, delaysMs: [120, 80] } }],
      ['a lost frame', { animation: { frames: 2, loop: 2, delaysMs: [100, 40] } }],
      ['a frame count without delays', { animation: { frames: 3, loop: 2, delaysMs: [200] } }],
      ['no timing', { animation: undefined }],
      [
        'a static output of another size',
        { motion: 'static' as const, animation: undefined, width: 255 },
      ],
    ])('fails rather than delivering an output timeline with %s', async (_name, facts) => {
      const { exit } = await outcome(
        [animation('a')],
        { a: sdr() },
        { w: '256' },
        processed(facts)
      );
      if (!Exit.isFailure(exit)) throw new Error('Expected a failure');
      expect(Cause.squash(exit.cause)).toMatchObject({
        _tag: 'SourceFailure',
        cause: 'invalid-processing-facts',
        persistent: true,
      });
    });

    it('rejects as unsupported an animation the encoder merged into one still', async () => {
      let closed = false;
      const { exit } = await outcome([animation('a')], { a: sdr() }, { w: '256' }, (job) =>
        processed({ motion: 'static', animation: undefined })(job).pipe(
          Effect.map((result) => ({
            ...result,
            close: () =>
              Effect.sync(() => {
                closed = true;
              }),
          }))
        )
      );
      expect(exit).toMatchObject({ _tag: 'Success', value: { kind: 'unsupported' } });
      expect(closed).toBe(true);
    });

    it('fails rather than delivering timing on an extracted static frame', async () => {
      const { exit } = await outcome(
        [animation('a')],
        { a: sdr() },
        { motion: 'static' },
        processed({ animation: timing })
      );
      if (!Exit.isFailure(exit)) throw new Error('Expected a failure');
      expect(Cause.squash(exit.cause)).toMatchObject({
        cause: 'invalid-processing-facts',
        persistent: true,
      });
    });

    it('accepts an opaque first frame of an animation with transparency elsewhere', async () => {
      const { exit, job: processedJob } = await outcome(
        [animation('a', { hasAlpha: true })],
        { a: sdr({ alpha: 'fractional' }) },
        { motion: 'static' },
        processed({ alpha: 'opaque' })
      );
      expect(processedJob).toMatchObject({ motion: 'static', alpha: 'fractional' });
      expect(exit).toMatchObject({ _tag: 'Success', value: { kind: 'rendition' } });
    });

    it.each([
      ['frames', { maxAnimationFrames: 2 }],
      ['decoded frame pixels', { maxAnimationPixels: 3 * 512 * 512 - 1 }],
    ])(
      'rejects animated output beyond the %s limit while still extracting the first frame',
      async (_name, renditionLimits) => {
        const limited = async (query: Record<string, string>, status: 'inspected' | 'pending') => {
          const inspection =
            status === 'pending'
              ? ({ status, retryAt: Date.now() + 2000, facts: null } as const)
              : sdr();
          const h = harness(asset([animation('a')], 'a', { a: inspection }), { renditionLimits });
          try {
            return (await h.deliver(query, { bytes: false })).kind;
          } finally {
            await h.runtime.dispose();
          }
        };
        expect(await limited({ w: '256' }, 'inspected')).toBe('unsupported');
        expect(await limited({ format: 'gif' }, 'pending')).toBe('unsupported');
        expect(await limited({ w: '256', motion: 'static' }, 'inspected')).toBe('rendition');
      }
    );

    it('processes an animation exactly at the limits', async () => {
      const h = harness(asset([animation('a')], 'a', { a: sdr() }), {
        renditionLimits: { maxAnimationFrames: 3, maxAnimationPixels: 3 * 512 * 512 },
      });
      try {
        expect((await h.deliver({ w: '256' }, { bytes: false })).kind).toBe('rendition');
      } finally {
        await h.runtime.dispose();
      }
    });

    it('waits for a pending animation that could keep its timing in the requested format', async () => {
      const pending = { status: 'pending', retryAt: Date.now() + 2000, facts: null } as const;
      expect(await job([animation('a')], { a: pending }, { format: 'gif' })).toBe(
        'metadata-pending'
      );
      expect(
        await job(
          [animation('a', { animation: { ...timing, delaysMs: [100, 15, 60] } })],
          { a: pending },
          { format: 'gif' }
        )
      ).toBe('unsupported');
    });
  });
});
