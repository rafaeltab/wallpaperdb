import { createHash } from 'node:crypto';
import { Effect, Layer, ManagedRuntime } from 'effect';
import { describe, expect, it } from 'vitest';
import {
  type ConfiguredAnimationLimits,
  initialSourcePolicies,
  MandatoryInspection,
  PictureCrop,
  type PictureCropJob,
  type PictureCropResult,
  SourceBytes,
  type SourceFacts,
  type SourceFailure,
  SourceStore,
  Sources,
  type SourcesPort,
  sourcesLayer,
} from '../src/capabilities/sources/index.js';
import { controlledBytes } from './fixtures/controlled-bytes.js';
import {
  controlledSources,
  unusedMaterializedBytesLayer,
  unusedRenditionProcessorLayer,
} from './fixtures/controlled-sources.js';
import { capabilityTests } from './helpers/tags.js';

const owner = { namespace: 'clerk', subject: 'owner' };
const intent = { operation: 'add', expectedSourceSetRevision: '0' } as const;
const text = (value: string) => new TextEncoder().encode(value);
const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const upload = (bytes: Uint8Array) =>
  Object.assign(
    (async function* () {
      yield bytes;
    })(),
    { cancel: () => {} }
  );

const fullSquare = { x: 0, y: 0, width: 1, height: 1 };
const animatedFacts = (
  size: number,
  frames: number
): Omit<SourceFacts, 'digest' | 'byteLength'> => ({
  model: 'animated-hdr-pq-avif',
  mimeType: 'image/avif',
  width: size,
  height: size,
  orientation: 1,
  animation: { frames, loop: 0, delaysMs: Array.from({ length: frames }, () => 40) },
});
const cropped = (facts: Omit<SourceFacts, 'digest' | 'byteLength'>): PictureCropResult => {
  const bytes = text('cropped');
  return {
    kind: 'cropped',
    bytes,
    facts: {
      ...facts,
      width: 512,
      height: 512,
      byteLength: bytes.byteLength,
      digest: sha256(bytes),
    },
  };
};

async function withFixture(
  options: {
    readonly facts: Omit<SourceFacts, 'digest' | 'byteLength'>;
    readonly animationLimits?: ConfiguredAnimationLimits;
  },
  fn: (f: {
    readonly crops: PictureCropJob[];
    readonly propose: () => Promise<string>;
    readonly send: (id: string) => Promise<unknown>;
    readonly crop: (id: string) => Promise<unknown>;
  }) => Promise<void>
) {
  const store = controlledSources({
    asset: { id: 'asset_1', applicationId: 'user', assetType: 'picture', owner },
    sourceSetRevision: '0',
    deliveryRevision: '0',
    sources: [],
    candidates: [],
    nonterminalCandidateCount: 0,
    defaultSourceId: null,
    initialAnalysisSourceId: null,
  });
  const bytes = controlledBytes();
  const crops: PictureCropJob[] = [];
  const digests = new Map<string, { digest: string; byteLength: number }>();
  const runtime = ManagedRuntime.make(
    sourcesLayer({
      revision: 'revision-1',
      types: { picture: initialSourcePolicies.picture },
      ...(options.animationLimits ? { renditionLimits: options.animationLimits } : {}),
    }).pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.succeed(SourceStore, store.port),
          Layer.succeed(SourceBytes, {
            ...bytes,
            put: (id, content, digest, part) => {
              if (part !== 'crop') digests.set(id, { digest, byteLength: content.byteLength });
              return bytes.put(id, content, digest, part);
            },
          }),
          Layer.succeed(MandatoryInspection, {
            inspect: (id) =>
              Effect.sync(() => ({
                kind: 'verified' as const,
                facts: { ...options.facts, ...(digests.get(id) ?? { digest: '', byteLength: 0 }) },
              })),
          }),
          Layer.succeed(PictureCrop, {
            supports: () => true,
            crop: (job) =>
              Effect.sync(() => {
                crops.push(job);
                return cropped(options.facts);
              }),
          }),
          unusedRenditionProcessorLayer,
          unusedMaterializedBytesLayer
        )
      )
    )
  );
  const sources = <A>(use: (port: SourcesPort) => Effect.Effect<A, SourceFailure>) =>
    runtime.runPromise(Sources.use(use));
  try {
    await fn({
      crops,
      propose: async () => {
        const outcome = await sources((s) =>
          s.create(owner, 'asset_1', { ...intent, idempotencyKey: crypto.randomUUID() })
        );
        if (outcome.kind !== 'candidate') throw new Error(`Refused: ${JSON.stringify(outcome)}`);
        return outcome.candidate.candidateId;
      },
      send: (id) =>
        sources((s) => s.uploadTemporary(owner, 'asset_1', id, upload(text('original')))),
      crop: (id) => sources((s) => s.crop(owner, 'asset_1', id, fullSquare)),
    });
  } finally {
    await runtime.dispose();
  }
}

describe('temporary picture HDR limits', capabilityTests, () => {
  it('rejects a temporary HDR picture exceeding maxHdrSourcePixels as a geometry limit', () =>
    withFixture(
      {
        facts: {
          model: 'hdr-pq-avif',
          mimeType: 'image/avif',
          width: 4096,
          height: 4097,
          orientation: 1,
        },
      },
      async (f) => {
        const id = await f.propose();
        expect(await f.send(id)).toMatchObject({
          candidate: { status: 'rejected', reason: 'geometry-limit' },
        });
      }
    ));

  it('derives and forwards maxOutputFrames for animated HDR crops from animation limits and square size', () =>
    withFixture(
      {
        facts: animatedFacts(64, 4),
        animationLimits: { maxAnimationFrames: 10000, maxAnimationPixels: 2 * 512 * 512 },
      },
      async (f) => {
        const id = await f.propose();
        expect(await f.send(id)).toMatchObject({ candidate: { status: 'awaiting-crop' } });
        expect(await f.crop(id)).toMatchObject({ candidate: { status: 'ready' } });
        expect(f.crops).toMatchObject([
          { pixels: { left: 0, top: 0, size: 64 }, size: 512, maxOutputFrames: 2 },
        ]);
      }
    ));

  it('rejects an animated HDR crop with encoded-size-limit without invoking PictureCrop when fewer than two frames fit', () =>
    withFixture(
      {
        facts: animatedFacts(64, 4),
        animationLimits: { maxAnimationFrames: 10000, maxAnimationPixels: 512 * 512 },
      },
      async (f) => {
        const id = await f.propose();
        expect(await f.send(id)).toMatchObject({ candidate: { status: 'awaiting-crop' } });
        expect(await f.crop(id)).toMatchObject({
          candidate: { status: 'rejected', reason: 'encoded-size-limit' },
        });
        expect(f.crops).toEqual([]);
      }
    ));

  it('rejects a previously uploaded animated HDR candidate as unsupported-source-model when limits are lowered before crop', async () => {
    const facts = animatedFacts(64, 120);
    const store = controlledSources({
      asset: { id: 'asset_1', applicationId: 'user', assetType: 'picture', owner },
      sourceSetRevision: '0',
      deliveryRevision: '0',
      sources: [],
      candidates: [],
      nonterminalCandidateCount: 0,
      defaultSourceId: null,
      initialAnalysisSourceId: null,
    });
    const bytes = controlledBytes();
    const crops: PictureCropJob[] = [];
    const digests = new Map<string, { digest: string; byteLength: number }>();
    const makeRuntime = (animationLimits?: ConfiguredAnimationLimits) =>
      ManagedRuntime.make(
        sourcesLayer({
          revision: 'revision-1',
          types: { picture: initialSourcePolicies.picture },
          ...(animationLimits ? { renditionLimits: animationLimits } : {}),
        }).pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.succeed(SourceStore, store.port),
              Layer.succeed(SourceBytes, {
                ...bytes,
                put: (id, content, digest, part) => {
                  if (part !== 'crop') digests.set(id, { digest, byteLength: content.byteLength });
                  return bytes.put(id, content, digest, part);
                },
              }),
              Layer.succeed(MandatoryInspection, {
                inspect: (id) =>
                  Effect.sync(() => ({
                    kind: 'verified' as const,
                    facts: { ...facts, ...(digests.get(id) ?? { digest: '', byteLength: 0 }) },
                  })),
              }),
              Layer.succeed(PictureCrop, {
                supports: () => true,
                crop: (job) =>
                  Effect.sync(() => {
                    crops.push(job);
                    return cropped(facts);
                  }),
              }),
              unusedRenditionProcessorLayer,
              unusedMaterializedBytesLayer
            )
          )
        )
      );
    const higher = makeRuntime({
      maxAnimationFrames: 10000,
      maxAnimationPixels: 50000000,
      hdrAnimation: { maxAnimationFrames: 190, maxAnimationPixels: 50000000 },
    });
    const lower = makeRuntime();
    try {
      const proposed = await higher.runPromise(
        Sources.use((s) => s.create(owner, 'asset_1', { ...intent, idempotencyKey: 'lowered' }))
      );
      if (proposed.kind !== 'candidate') throw new Error(`Refused: ${JSON.stringify(proposed)}`);
      const id = proposed.candidate.candidateId;
      expect(
        await higher.runPromise(
          Sources.use((s) => s.uploadTemporary(owner, 'asset_1', id, upload(text('original'))))
        )
      ).toMatchObject({ candidate: { status: 'awaiting-crop' } });
      expect(
        await lower.runPromise(Sources.use((s) => s.crop(owner, 'asset_1', id, fullSquare)))
      ).toMatchObject({ candidate: { status: 'rejected', reason: 'unsupported-source-model' } });
      expect(crops).toEqual([]);
    } finally {
      await Promise.all([higher.dispose(), lower.dispose()]);
    }
  });
});
