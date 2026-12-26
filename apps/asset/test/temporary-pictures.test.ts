import { createHash } from 'node:crypto';
import { Effect, Layer, ManagedRuntime } from 'effect';
import { describe, expect, it, vi } from 'vitest';
import {
  type ConfiguredAnimationLimits,
  initialSourcePolicies,
  MandatoryInspection,
  PictureCrop,
  type PictureCropJob,
  type PictureCropResult,
  SourceBytes,
  type SourceFacts,
  SourceFailure,
  type SourcePolicy,
  SourceStore,
  Sources,
  type SourcesPort,
  sourcesLayer,
  TemporaryPictureBytes,
  TemporaryPictures,
  type TemporaryPicturesPort,
  temporaryPicturesLayer,
} from '../src/capabilities/sources/index.js';
import { controlledCandidateBytes } from './fixtures/controlled-bytes.js';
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
/** A 1000 x 500 picture: the middle half of its width is a square. */
const middle = { x: 0.25, y: 0, width: 0.5, height: 1 };
const original: Omit<SourceFacts, 'digest' | 'byteLength'> = {
  model: 'hdr-pq-avif',
  mimeType: 'image/avif',
  width: 1000,
  height: 500,
  orientation: 6,
};
const animated = (size: number, frames: number) => ({
  ...original,
  model: 'animated-hdr-pq-avif',
  width: size,
  height: size,
  animation: { frames, loop: 0, delaysMs: Array.from({ length: frames }, () => 40) },
});
const cropped = (content: string, facts: Partial<SourceFacts> = {}): PictureCropResult => ({
  kind: 'cropped',
  bytes: text(content),
  facts: {
    ...original,
    width: 512,
    height: 512,
    orientation: 1,
    byteLength: text(content).byteLength,
    digest: sha256(text(content)),
    ...facts,
  },
});

function fixture(
  options: {
    assetType?: 'picture' | 'wallpaper';
    policy?: SourcePolicy;
    supported?: boolean;
    animationLimits?: ConfiguredAnimationLimits;
  } = {}
) {
  const { assetType = 'picture', policy = initialSourcePolicies[assetType] } = options;
  const store = controlledSources({
    asset: { id: 'asset_1', applicationId: 'user', assetType, owner },
    sourceSetRevision: '0',
    deliveryRevision: '0',
    sources: [],
    candidates: [],
    nonterminalCandidateCount: 0,
    defaultSourceId: null,
    initialAnalysisSourceId: null,
  });
  const bytes = controlledCandidateBytes();
  const inspected: SourcePolicy[] = [];
  const inspectOptions: Array<unknown> = [];
  const crops: PictureCropJob[] = [];
  const digests = new Map<string, { digest: string; byteLength: number }>();
  const behavior = {
    facts: original,
    crop: (_job: PictureCropJob): Effect.Effect<PictureCropResult, SourceFailure> =>
      Effect.succeed(cropped('the crop')),
  };
  const types = { [assetType]: policy };
  const runtime = ManagedRuntime.make(
    Layer.merge(
      sourcesLayer({ revision: 'revision-1', types }),
      temporaryPicturesLayer({
        types,
        ...(options.animationLimits ? { animationLimits: options.animationLimits } : {}),
      })
    ).pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.succeed(SourceStore, store.port),
          Layer.succeed(SourceBytes, {
            ...bytes.sources,
            put: (id, content, digest) => {
              digests.set(id, { digest, byteLength: content.byteLength });
              return bytes.sources.put(id, content, digest);
            },
          }),
          Layer.succeed(TemporaryPictureBytes, bytes.temporary),
          Layer.succeed(MandatoryInspection, {
            inspect: (id, applied, inspectOpts) =>
              Effect.sync(() => {
                inspected.push(applied);
                inspectOptions.push(inspectOpts);
                const sent = digests.get(id) ?? { digest: '', byteLength: 0 };
                return { kind: 'verified', facts: { ...behavior.facts, ...sent } } as const;
              }),
          }),
          Layer.succeed(PictureCrop, {
            supports: () => options.supported ?? true,
            crop: (job) =>
              Effect.suspend(() => {
                crops.push(job);
                return behavior.crop(job);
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
  const pictures = <A>(use: (port: TemporaryPicturesPort) => Effect.Effect<A, SourceFailure>) =>
    runtime.runPromise(TemporaryPictures.use(use));
  return {
    behavior,
    inspected,
    inspectOptions,
    crops,
    sources,
    pictures,
    propose: async (key = 'edit') => {
      const outcome = await sources((s) =>
        s.create(owner, 'asset_1', { ...intent, idempotencyKey: key })
      );
      if (outcome.kind !== 'candidate') throw new Error(`Refused: ${JSON.stringify(outcome)}`);
      return outcome.candidate.candidateId;
    },
    send: (id: string, content: Uint8Array = text('the original')) =>
      pictures((p) => p.upload(owner, 'asset_1', id, upload(content))),
    crop: (id: string, region = middle) => pictures((p) => p.crop(owner, 'asset_1', id, region)),
    status: (id: string) => sources((s) => s.status(owner, 'asset_1', id)),
    accept: (id: string) => sources((s) => s.accept(owner, 'asset_1', id, intent)),
    list: () => sources((s) => s.list(owner, 'asset_1')),
    dispose: () => runtime.dispose(),
  };
}
const read = async (bytes: AsyncIterable<Uint8Array>) => {
  const chunks: Uint8Array[] = [];
  for await (const chunk of bytes) chunks.push(chunk);
  return Buffer.concat(chunks).toString();
};

describe('temporary pictures', capabilityTests, () => {
  it('accepts the crop as the Source and never the uploaded original', async () => {
    const f = fixture();
    try {
      const id = await f.propose();
      expect(await f.send(id)).toMatchObject({
        kind: 'candidate',
        candidate: { status: 'awaiting-crop' },
      });
      expect(await f.accept(id)).toEqual({ kind: 'rejected', reason: 'candidate-not-ready' });
      expect(await f.crop(id)).toMatchObject({ kind: 'candidate', candidate: { status: 'ready' } });
      expect(f.crops).toMatchObject([
        { region: middle, size: 512, maxOutputBytes: 5242880, facts: { width: 1000, height: 500 } },
      ]);
      const accepted = await f.accept(id);
      if (accepted.kind !== 'candidate') throw new Error('Expected an accepted candidate');
      expect(accepted.candidate).toMatchObject({ status: 'accepted', sourceSetRevision: '1' });
      expect(await f.list()).toMatchObject({
        asset: { sources: [{ facts: { model: 'hdr-pq-avif', width: 512, height: 512 } }] },
      });
      const { sourceId } = accepted.candidate;
      const source = await f.sources((s) => s.original(owner, 'asset_1', sourceId));
      if (source.kind !== 'original') throw new Error('Expected the Source');
      expect(await read(source.bytes)).toBe('the crop');
    } finally {
      await f.dispose();
    }
  });

  it('holds the original to the temporary limit and the crop to the admission limit', async () => {
    const { picture } = initialSourcePolicies;
    const f = fixture({
      policy: {
        ...picture,
        temporaryInput: { ...picture.temporaryInput, maxBytes: 20 },
        admission: { ...picture.admission, maxBytes: 10 },
      },
    });
    try {
      const large = await f.propose('large');
      expect(await f.send(large, new Uint8Array(21))).toEqual({
        kind: 'rejected',
        reason: 'encoded-size-limit',
      });
      expect(await f.send(large, new Uint8Array(20))).toMatchObject({
        candidate: { status: 'awaiting-crop' },
      });
      expect(f.inspected.map(({ admission }) => admission)).toEqual([
        {
          sourceModels: picture.admission.sourceModels,
          maxBytes: 20,
          maxPixels: 16777216,
          maxAxis: 16777216,
        },
      ]);
      f.behavior.crop = () => Effect.succeed(cropped('eleven byte'));
      expect(await f.crop(large)).toMatchObject({
        candidate: { status: 'rejected', reason: 'encoded-size-limit' },
      });
      const unencodable = await f.propose('unencodable');
      await f.send(unencodable);
      f.behavior.crop = () => Effect.succeed({ kind: 'output-limit-exceeded' });
      expect(await f.crop(unencodable)).toMatchObject({
        candidate: { status: 'rejected', reason: 'encoded-size-limit' },
      });
    } finally {
      await f.dispose();
    }
  });

  it.each([
    { name: 'reaches past the edge', region: { x: 0.75, y: 0, width: 0.5, height: 1 } },
    { name: 'starts before the edge', region: { x: -0.1, y: 0, width: 0.5, height: 1 } },
    { name: 'is not square as displayed', region: { x: 0, y: 0, width: 0.5, height: 0.5 } },
    { name: 'is empty', region: { x: 0, y: 0, width: 0, height: 0 } },
    { name: 'is not a number', region: { x: Number.NaN, y: 0, width: 0.5, height: 1 } },
  ])('rejects a crop that $name and still takes a valid one', async ({ region }) => {
    const f = fixture();
    try {
      const id = await f.propose();
      await f.send(id);
      expect(await f.crop(id, region)).toEqual({ kind: 'rejected', reason: 'invalid-crop' });
      expect(f.crops).toEqual([]);
      expect(await f.crop(id)).toMatchObject({ candidate: { status: 'ready' } });
    } finally {
      await f.dispose();
    }
  });

  it('hides the temporary picture from everyone but its Owner', async () => {
    const f = fixture();
    const stranger = { ...owner, subject: 'stranger' };
    try {
      const id = await f.propose();
      expect(
        await f.pictures((p) => p.upload(stranger, 'asset_1', id, upload(text('theirs'))))
      ).toEqual({ kind: 'unavailable' });
      await f.send(id);
      expect(await f.pictures((p) => p.crop(stranger, 'asset_1', id, middle))).toEqual({
        kind: 'unavailable',
      });
      expect(f.crops).toEqual([]);
      expect(await f.list()).toMatchObject({ asset: { sources: [], defaultSourceId: null } });
    } finally {
      await f.dispose();
    }
  });

  it('keeps a crop that finishes after its cancellation out of the Asset', async () => {
    const f = fixture();
    try {
      const id = await f.propose();
      await f.send(id);
      f.behavior.crop = () =>
        Effect.promise(async () => {
          await f.sources((s) => s.cancel(owner, 'asset_1', id));
          return cropped('too late');
        });
      expect(await f.crop(id)).toMatchObject({ candidate: { status: 'cancelled' } });
      expect(await f.accept(id)).toEqual({ kind: 'rejected', reason: 'candidate-not-ready' });
    } finally {
      await f.dispose();
    }
  });

  it('continues the same crop after busy processing but takes no second region', async () => {
    const f = fixture();
    try {
      const id = await f.propose();
      await f.send(id);
      f.behavior.crop = () =>
        Effect.fail(
          new SourceFailure({ operation: 'crop-picture', cause: 'busy', bound: 'capacity' })
        );
      await expect(f.crop(id)).rejects.toMatchObject({ bound: 'capacity' });
      expect(await f.status(id)).toMatchObject({ candidate: { status: 'awaiting-crop' } });
      f.behavior.crop = () => Effect.succeed(cropped('the crop'));
      expect(await f.crop(id, { ...middle, x: 0 })).toEqual({
        kind: 'rejected',
        reason: 'candidate-crop-conflict',
      });
      expect(await f.crop(id)).toMatchObject({ candidate: { status: 'ready' } });
      expect(await f.crop(id)).toMatchObject({ candidate: { status: 'ready' } });
      expect(f.crops).toHaveLength(2);
    } finally {
      await f.dispose();
    }
  });

  it('ends the candidate when its picture needs more processing than Asset allows', async () => {
    const f = fixture();
    try {
      const id = await f.propose('edit');
      await f.send(id);
      f.behavior.crop = () => Effect.succeed({ kind: 'processing-limit-exceeded' });
      expect(await f.crop(id)).toMatchObject({
        candidate: { status: 'rejected', reason: 'geometry-limit' },
      });
    } finally {
      await f.dispose();
    }
  });

  it('ends the candidate when its picture cannot be decoded', async () => {
    const f = fixture();
    try {
      const id = await f.propose();
      await f.send(id);
      f.behavior.crop = () =>
        Effect.fail(
          new SourceFailure({ operation: 'crop-picture', cause: 'broken', persistent: true })
        );
      expect(await f.crop(id)).toMatchObject({
        candidate: { status: 'rejected', reason: 'invalid-image' },
      });
    } finally {
      await f.dispose();
    }
  });

  it('refuses to crop an expired temporary picture', async () => {
    const { abandonedMs } = initialSourcePolicies.picture.temporaryInput;
    const f = fixture();
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const id = await f.propose();
      await f.send(id);
      vi.setSystemTime(Date.now() + abandonedMs);
      expect(await f.crop(id)).toMatchObject({
        candidate: { status: 'rejected', reason: 'temporary-input-expired' },
      });
      expect(f.crops).toEqual([]);
    } finally {
      vi.useRealTimers();
      await f.dispose();
    }
  });

  it('refuses a temporary picture that arrives after its own expiry', async () => {
    const { picture } = initialSourcePolicies;
    const f = fixture({
      policy: { ...picture, temporaryInput: { ...picture.temporaryInput, abandonedMs: 0 } },
    });
    try {
      expect(await f.send(await f.propose())).toMatchObject({
        candidate: { status: 'rejected', reason: 'temporary-input-expired' },
      });
      expect(f.inspected).toEqual([]);
    } finally {
      await f.dispose();
    }
  });

  it('refuses animated HDR and still takes still HDR when only still HDR is configured', async () => {
    const { picture } = initialSourcePolicies;
    const sourceModels = ['sdr-webp', 'animated-sdr-webp', 'hdr-pq-avif', 'hdr-hlg-avif'];
    const f = fixture({
      policy: { ...picture, admission: { ...picture.admission, sourceModels } },
    });
    try {
      expect(await f.send(await f.propose('still'))).toMatchObject({
        candidate: { status: 'awaiting-crop' },
      });
      f.behavior.facts = animated(512, 2);
      expect(await f.send(await f.propose('animated'))).toMatchObject({
        candidate: { status: 'rejected', reason: 'unsupported-source-model' },
      });
    } finally {
      await f.dispose();
    }
  });

  it('refuses pictures Asset cannot crop and types without canonical pictures', async () => {
    const f = fixture({ supported: false });
    const { picture } = initialSourcePolicies;
    const excluded = fixture({
      policy: { ...picture, admission: { ...picture.admission, sourceModels: ['sdr-webp'] } },
    });
    const wallpaper = fixture({ assetType: 'wallpaper' });
    try {
      const unsupported = { candidate: { status: 'rejected', reason: 'unsupported-source-model' } };
      expect(await f.send(await f.propose())).toMatchObject(unsupported);
      expect(await excluded.send(await excluded.propose())).toMatchObject(unsupported);
      expect(await wallpaper.send(await wallpaper.propose())).toEqual({
        kind: 'rejected',
        reason: 'unsupported-operation',
      });
    } finally {
      await Promise.all([f.dispose(), excluded.dispose(), wallpaper.dispose()]);
    }
  });

  it('refuses an HDR picture that is sent as the Source without a crop', async () => {
    const f = fixture();
    try {
      f.behavior.facts = { ...original, width: 512, height: 512, orientation: 1 };
      const id = await f.propose();
      expect(
        await f.sources((s) => s.upload(owner, 'asset_1', id, upload(text('an HDR square'))))
      ).toMatchObject({ candidate: { status: 'rejected', reason: 'unsupported-source-model' } });
    } finally {
      await f.dispose();
    }
  });

  it('never makes a Source from a temporary picture that is sent again as one', async () => {
    const f = fixture();
    try {
      const id = await f.propose();
      await f.send(id);
      expect(
        await f.sources((s) => s.upload(owner, 'asset_1', id, upload(text('the original'))))
      ).toMatchObject({ candidate: { status: 'awaiting-crop' } });
      expect(
        await f.sources((s) => s.upload(owner, 'asset_1', id, upload(text('other bytes'))))
      ).toEqual({ kind: 'rejected', reason: 'byte-digest-conflict' });
      const plain = await f.propose('plain');
      f.behavior.facts = { ...original, model: 'sdr-webp', width: 512, height: 512 };
      await f.sources((s) => s.upload(owner, 'asset_1', plain, upload(text('a WebP'))));
      expect(await f.crop(plain)).toEqual({ kind: 'rejected', reason: 'candidate-not-ready' });
    } finally {
      await f.dispose();
    }
  });

  it('takes a longer animated HDR upload when the configured ceiling allows it', async () => {
    const f = fixture({
      animationLimits: {
        maxAnimationFrames: 10000,
        maxAnimationPixels: 50000000,
        hdrAnimation: { maxAnimationFrames: 190, maxAnimationPixels: 50000000 },
      },
    });
    try {
      f.behavior.facts = animated(512, 190);
      expect(await f.send(await f.propose('longest'))).toMatchObject({
        candidate: { status: 'awaiting-crop' },
      });
      f.behavior.facts = animated(512, 191);
      expect(await f.send(await f.propose('longer'))).toMatchObject({
        candidate: { status: 'rejected', reason: 'geometry-limit' },
      });
    } finally {
      await f.dispose();
    }
  });

  it('clamps caller animation limits to the HDR crop ceiling when inspecting temporary uploads', async () => {
    const f = fixture({
      animationLimits: { maxAnimationFrames: 10000, maxAnimationPixels: 50000000 },
    });
    try {
      const id = await f.propose();
      await f.send(id);
      expect(f.inspectOptions).toEqual([
        { animationLimits: { maxAnimationFrames: 95, maxAnimationPixels: 25000000 } },
      ]);
    } finally {
      await f.dispose();
    }
  });

  it.each([
    { name: 'more than 95 frames at small dimensions', size: 128, frames: 96 },
    {
      name: 'more than 25 million animated pixels within 95 frames',
      size: 540,
      frames: 90,
    },
  ])('refuses an animated HDR upload with $name as a geometry limit', async ({ size, frames }) => {
    const f = fixture();
    try {
      f.behavior.facts = animated(size, frames);
      const id = await f.propose();
      expect(await f.send(id)).toMatchObject({
        candidate: { status: 'rejected', reason: 'geometry-limit' },
      });
    } finally {
      await f.dispose();
    }
  });

  it('refuses a non-HDR animated upload over 95 frames as an unsupported model rather than a geometry limit', async () => {
    const f = fixture({ supported: false });
    try {
      f.behavior.facts = {
        ...original,
        model: 'animated-sdr-webp',
        mimeType: 'image/webp',
        width: 512,
        height: 512,
        animation: { frames: 120, loop: 0, delaysMs: Array.from({ length: 120 }, () => 40) },
      };
      const id = await f.propose();
      expect(await f.send(id)).toMatchObject({
        candidate: { status: 'rejected', reason: 'unsupported-source-model' },
      });
    } finally {
      await f.dispose();
    }
  });
});
