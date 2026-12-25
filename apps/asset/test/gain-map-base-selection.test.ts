import { Effect, Layer, ManagedRuntime } from 'effect';
import { expect, it } from 'vitest';
import {
  type AcceptedSource,
  gainMapBaseQualification,
  initialSourcePolicies,
  MandatoryInspection,
  normalizeRenditionRequest,
  processorQualification,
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
} from './fixtures/controlled-sources.js';
import { capabilityTests } from './helpers/tags.js';

const gainMapSource: AcceptedSource = {
  sourceId: 'photo',
  layout: 'asset-layout-1',
  facts: {
    model: 'gain-map-iso-jpeg',
    mimeType: 'image/jpeg',
    width: 384,
    height: 512,
    byteLength: 3,
    digest: 'a'.repeat(64),
    hasAlpha: false,
    orientation: 1,
  },
};
const stateWith = (gamut: 'srgb' | 'p3' | 'rec2020'): SourceState => ({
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
  sources: [gainMapSource],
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

/** Delivers one request for the gain-map Source and returns the job the processor was given. */
async function jobFor(
  query: Record<string, unknown>,
  gamut: 'srgb' | 'p3' | 'rec2020' = 'p3',
  hdrTools = false,
  bytes = true
) {
  const jobs: RenditionProcessingJob[] = [];
  const runtime = ManagedRuntime.make(
    sourcesLayer({ revision: 'revision-1', types: initialSourcePolicies }).pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.succeed(SourceStore, controlledSources(stateWith(gamut)).port),
          Layer.succeed(SourceBytes, {
            put: () => Effect.die('unused'),
            prepare: () => Effect.die('unused'),
            read: () => Effect.die('unused'),
          }),
          Layer.succeed(MandatoryInspection, { inspect: () => Effect.die('unused') }),
          unusedMaterializedBytesLayer,
          Layer.succeed(
            RenditionProcessor,
            controlledRenditionProcessor({
              qualification: processorQualification(hdrTools),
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

it(
  'resolves an SDR WebP request for a gain-map JPEG to its authored base, at any size',
  capabilityTests,
  async () => {
    for (const hdrTools of [false, true])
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
      }
  }
);

it('keeps the samples of a base that is already sRGB', capabilityTests, async () => {
  expect((await jobFor(display, 'srgb')).job).toMatchObject({
    path: 'embedded-sdr-base',
    gamutOperation: 'keep',
  });
});

it(
  'leaves a base in other primaries, a lossy format and an HDR resize unsupported',
  capabilityTests,
  async () => {
    expect(await jobFor(display, 'rec2020')).toEqual({ kind: 'unsupported', job: undefined });
    expect(await jobFor({ ...display, format: 'jpg' })).toEqual({
      kind: 'unsupported',
      job: undefined,
    });
    expect(await jobFor({ w: '192' }, 'p3', true)).toEqual({ kind: 'unsupported', job: undefined });
  }
);

it(
  'delivers the gain-map JPEG itself, without processing, when nothing is changed',
  capabilityTests,
  async () => {
    expect(await jobFor({}, 'p3', false, false)).toEqual({ kind: 'rendition', job: undefined });
  }
);

it(
  'reports metadata-pending while inspection is unfinished only when the authored base could satisfy the request',
  capabilityTests,
  async () => {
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
                prepare: () => Effect.die('unused'),
                read: () => Effect.die('unused'),
              }),
              Layer.succeed(MandatoryInspection, { inspect: () => Effect.die('unused') }),
              unusedMaterializedBytesLayer,
              Layer.succeed(
                RenditionProcessor,
                controlledRenditionProcessor({ qualification: gainMapBaseQualification })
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
    expect(await pendingKind({ format: 'webp', range: 'sdr', gamut: 'p3', w: '192' })).toBe(
      'unsupported'
    );
    expect(
      await pendingKind({ format: 'webp', range: 'sdr', gamut: 'srgb', depth: '10', w: '192' })
    ).toBe('unsupported');
    expect(await pendingKind({ format: 'webp', range: 'hdr', gamut: 'srgb', w: '192' })).toBe(
      'unsupported'
    );
  }
);
