import { Effect, Layer, ManagedRuntime } from 'effect';
import { describe, expect, it } from 'vitest';
import {
  MandatoryInspection,
  SourceBytes,
  SourceFailure,
  SourceStore,
  Sources,
  initialSourcePolicies,
  normalizeRenditionRequest,
  sourcesLayer,
  type AcceptedSource,
  type RenditionRead,
  type SourceFacts,
  type SourceState,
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
  defaultSourceId: string | null = sources[0]?.sourceId ?? null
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
  } satisfies SourceState;
}
function harness(
  initial: SourceState,
  options: {
    readonly failRead?: boolean;
    readonly readLifetimeMs?: number;
    readonly assetId?: string;
  } = {}
) {
  const reads: string[] = [];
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
          Layer.succeed(MandatoryInspection, { inspect: () => Effect.die('unused') })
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
  return { deliver, failure, reads, closed, protections, stateWrites, runtime };
}

async function selected(
  sources: AcceptedSource[],
  query: Record<string, unknown>,
  defaultSourceId?: string
) {
  const { deliver, runtime } = harness(asset(sources, defaultSourceId));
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
      if (first.kind !== 'rendition') throw new Error('Expected rendition');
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
      if (first.kind !== 'rendition') throw new Error('Expected rendition');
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
        'preserved alpha on a matching non-Default',
        [
          source('default', { hasAlpha: true }),
          source('alpha', { width: 256, height: 256, hasAlpha: true }),
        ],
        { w: '256', gamut: 'inherit' },
        'alpha',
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
});
