import { Effect, Layer, ManagedRuntime } from 'effect';
import { expect, it } from 'vitest';
import {
  type AcceptedSource,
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
  unusedPictureCropLayer,
} from './fixtures/controlled-sources.js';
import { capabilityTests } from './helpers/tags.js';

const hdrSource: AcceptedSource = {
  sourceId: 'hdr',
  layout: 'asset-layout-1',
  facts: {
    model: 'hdr-pq-avif',
    mimeType: 'image/avif',
    width: 512,
    height: 512,
    byteLength: 3,
    digest: 'a'.repeat(64),
    hasAlpha: false,
    orientation: 1,
  },
};
const state: SourceState = {
  asset: {
    id: 'asset_1',
    applicationId: 'user',
    assetType: 'picture',
    owner: { namespace: 'clerk', subject: 'owner' },
  },
  sourceSetRevision: '3',
  deliveryRevision: '7',
  defaultSourceId: 'hdr',
  initialAnalysisSourceId: 'hdr',
  sources: [hdrSource],
  candidates: [],
  nonterminalCandidateCount: 0,
  inspections: {
    hdr: {
      status: 'inspected',
      facts: {
        range: 'hdr',
        gamut: 'rec2020',
        depth: { kind: 'single', bits: 10 },
        alpha: 'opaque',
      },
    },
  },
};

/** Delivers one request for the HDR Source and returns the job the processor was given. */
async function jobFor(query: Record<string, unknown>, hdrTools: boolean) {
  const jobs: RenditionProcessingJob[] = [];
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
      Sources.use((sources) => sources.deliver('asset_1', parsed.request, { bytes: true }))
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
  'resolves an SDR WebP request without a depth for an HDR Source to the 8-bit WebP path',
  capabilityTests,
  async () => {
    for (const query of [display, { ...display, w: '256' }]) {
      const { kind, job } = await jobFor(query, true);
      expect(kind).toBe('rendition');
      expect(job).toMatchObject({
        sourceId: 'hdr',
        path: 'hdr-to-sdr',
        format: 'webp',
        mimeType: 'image/webp',
        range: 'sdr',
        gamut: 'srgb',
        depth: { kind: 'single', bits: 8 },
        gamutOperation: 'convert',
      });
    }
  }
);

it('keeps that request unsupported without the native HDR tools', capabilityTests, async () => {
  expect(await jobFor(display, false)).toEqual({ kind: 'unsupported', job: undefined });
});
