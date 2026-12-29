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
  const bytes = controlledBytes();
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
    sourcesLayer({
      revision: 'revision-1',
      types,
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
  return {
    behavior,
    inspected,
    inspectOptions,
    crops,
    sources,
    propose: async (key = 'edit') => {
      const outcome = await sources((s) =>
        s.create(owner, 'asset_1', { ...intent, idempotencyKey: key })
      );
      if (outcome.kind !== 'candidate') throw new Error(`Refused: ${JSON.stringify(outcome)}`);
      return outcome.candidate.candidateId;
    },
    send: (id: string, content: Uint8Array = text('the original')) =>
      sources((s) => s.uploadTemporary(owner, 'asset_1', id, upload(content))),
    crop: (id: string, region = middle) => sources((s) => s.crop(owner, 'asset_1', id, region)),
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

const runFixture = async (
  fn: (f: ReturnType<typeof fixture>) => Promise<void>,
  options?: Parameters<typeof fixture>[0]
) => {
  const f = fixture(options);
  try {
    await fn(f);
  } finally {
    await f.dispose();
  }
};

const rejected = (reason: string) => ({ candidate: { status: 'rejected', reason } });

describe('temporary pictures', capabilityTests, () => {
  it('accepts the crop as the Source and never the uploaded original', () =>
    runFixture(async (f) => {
      const id = await f.propose();
      expect(await f.send(id)).toMatchObject({
        kind: 'candidate',
        candidate: { status: 'awaiting-crop' },
      });
      expect(await f.accept(id)).toEqual({ kind: 'rejected', reason: 'candidate-not-ready' });
      expect(await f.crop(id)).toMatchObject({ kind: 'candidate', candidate: { status: 'ready' } });
      expect(f.crops).toMatchObject([
        {
          pixels: { left: 250, top: 0, size: 500 },
          size: 512,
          maxOutputBytes: 5242880,
          facts: { width: 1000, height: 500 },
        },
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
    }));

  it('holds the original to the temporary limit and the crop to the admission limit', () => {
    const { picture } = initialSourcePolicies;
    return runFixture(
      async (f) => {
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
        expect(await f.crop(large)).toMatchObject(rejected('encoded-size-limit'));
        const unencodable = await f.propose('unencodable');
        await f.send(unencodable);
        f.behavior.crop = () => Effect.succeed({ kind: 'output-limit-exceeded' });
        expect(await f.crop(unencodable)).toMatchObject(rejected('encoded-size-limit'));
      },
      {
        policy: {
          ...picture,
          temporaryInput: { ...picture.temporaryInput, maxBytes: 20 },
          admission: { ...picture.admission, maxBytes: 10 },
        },
      }
    );
  });

  const box = (x: number, y: number, width: number, height: number) => ({ x, y, width, height });

  it('resolves fractional regions to whole displayed pixels within one pixel of square', async () => {
    const cases = [
      [4000, 3000, box(0.25, 0.1, 0.3, 0.4), { left: 1000, top: 300, size: 1200 }],
      [
        4000,
        3000,
        box(1 - 1000.4 / 4000, 0.5, 1000.4 / 4000, 1000.4 / 3000),
        { left: 3000, top: 1500, size: 1000 },
      ],
      [3, 3, box(0.5, 0.5, 0.5, 0.5), { left: 1, top: 1, size: 2 }],
      [4000, 3000, box(0, 0, 1200 / 4000, 1201 / 3000), { left: 0, top: 0, size: 1200 }],
    ] as const;
    for (const [width, height, region, pixels] of cases)
      await runFixture(async (f) => {
        f.behavior.facts = { ...original, width, height };
        const id = await f.propose();
        await f.send(id);
        expect(await f.crop(id, region)).toMatchObject({ candidate: { status: 'ready' } });
        expect(f.crops).toMatchObject([{ pixels }]);
      });
  });

  it.each([
    ['past right edge', box(0.75, 0, 0.5, 1)],
    ['past bottom edge', box(0, 0.7, 0.25, 0.5)],
    ['negative corner', box(-0.1, 0, 0.5, 1)],
    ['non-square', box(0, 0, 0.5, 0.5)],
    ['over 1px off square', box(0, 0, 200 / 1000, 202 / 500)],
    ['empty', box(0, 0, 0, 0)],
    ['below 1px', box(0, 0, 0.0001, 0.0002)],
    ['NaN', box(Number.NaN, 0, 0.5, 1)],
    ['infinite', box(0, 0, Number.POSITIVE_INFINITY, 1)],
  ] as const)('rejects a %s crop and still takes a valid one', (_name, region) =>
    runFixture(async (f) => {
      const id = await f.propose();
      await f.send(id);
      expect(await f.crop(id, region)).toEqual({ kind: 'rejected', reason: 'invalid-crop' });
      expect(f.crops).toEqual([]);
      expect(await f.crop(id)).toMatchObject({ candidate: { status: 'ready' } });
    })
  );

  it('hides the temporary picture from everyone but its Owner', () =>
    runFixture(async (f) => {
      const stranger = { ...owner, subject: 'stranger' };
      const id = await f.propose();
      expect(
        await f.sources((s) => s.uploadTemporary(stranger, 'asset_1', id, upload(text('theirs'))))
      ).toEqual({ kind: 'unavailable' });
      await f.send(id);
      expect(await f.sources((s) => s.crop(stranger, 'asset_1', id, middle))).toEqual({
        kind: 'unavailable',
      });
      expect(f.crops).toEqual([]);
      expect(await f.list()).toMatchObject({ asset: { sources: [], defaultSourceId: null } });
    }));

  it('keeps a crop that finishes after its cancellation out of the Asset', () =>
    runFixture(async (f) => {
      const id = await f.propose();
      await f.send(id);
      f.behavior.crop = () =>
        Effect.promise(async () => {
          await f.sources((s) => s.cancel(owner, 'asset_1', id));
          return cropped('too late');
        });
      expect(await f.crop(id)).toMatchObject({ candidate: { status: 'cancelled' } });
      expect(await f.accept(id)).toEqual({ kind: 'rejected', reason: 'candidate-not-ready' });
    }));

  it('continues the same crop after busy processing but takes no second region', () =>
    runFixture(async (f) => {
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
    }));

  it('ends the candidate when its picture needs more processing than Asset allows', () =>
    runFixture(async (f) => {
      const id = await f.propose('edit');
      await f.send(id);
      f.behavior.crop = () => Effect.succeed({ kind: 'processing-limit-exceeded' });
      expect(await f.crop(id)).toMatchObject(rejected('geometry-limit'));
    }));

  it('ends the candidate when its picture cannot be decoded', () =>
    runFixture(async (f) => {
      const id = await f.propose();
      await f.send(id);
      f.behavior.crop = () =>
        Effect.fail(
          new SourceFailure({ operation: 'crop-picture', cause: 'broken', persistent: true })
        );
      expect(await f.crop(id)).toMatchObject(rejected('invalid-image'));
    }));

  it('refuses to crop an expired temporary picture', () =>
    runFixture(async (f) => {
      const { abandonedMs } = initialSourcePolicies.picture.temporaryInput;
      vi.useFakeTimers({ toFake: ['Date'] });
      try {
        const id = await f.propose();
        await f.send(id);
        vi.setSystemTime(Date.now() + abandonedMs);
        expect(await f.crop(id)).toMatchObject(rejected('temporary-input-expired'));
        expect(f.crops).toEqual([]);
      } finally {
        vi.useRealTimers();
      }
    }));

  it('refuses a temporary picture that arrives after its own expiry', () => {
    const { picture } = initialSourcePolicies;
    return runFixture(
      async (f) => {
        expect(await f.send(await f.propose())).toMatchObject(rejected('temporary-input-expired'));
        expect(f.inspected).toEqual([]);
      },
      { policy: { ...picture, temporaryInput: { ...picture.temporaryInput, abandonedMs: 0 } } }
    );
  });

  it('refuses animated HDR and still takes still HDR when only still HDR is configured', () => {
    const { picture } = initialSourcePolicies;
    const sourceModels = ['sdr-webp', 'animated-sdr-webp', 'hdr-pq-avif', 'hdr-hlg-avif'];
    return runFixture(
      async (f) => {
        expect(await f.send(await f.propose('still'))).toMatchObject({
          candidate: { status: 'awaiting-crop' },
        });
        f.behavior.facts = animated(512, 2);
        expect(await f.send(await f.propose('animated'))).toMatchObject(
          rejected('unsupported-source-model')
        );
      },
      { policy: { ...picture, admission: { ...picture.admission, sourceModels } } }
    );
  });

  it('refuses pictures Asset cannot crop and types without canonical pictures', async () => {
    const { picture } = initialSourcePolicies;
    const unsupported = rejected('unsupported-source-model');
    await runFixture(
      async (f) => expect(await f.send(await f.propose())).toMatchObject(unsupported),
      { supported: false }
    );
    await runFixture(
      async (f) => expect(await f.send(await f.propose())).toMatchObject(unsupported),
      { policy: { ...picture, admission: { ...picture.admission, sourceModels: ['sdr-webp'] } } }
    );
    await runFixture(
      async (f) =>
        expect(await f.send(await f.propose())).toEqual({
          kind: 'rejected',
          reason: 'unsupported-operation',
        }),
      { assetType: 'wallpaper' }
    );
  });

  it.each(['hdr-pq-avif', 'gain-map-iso-jpeg'])(
    'refuses an %s picture that is sent as the Source without a crop',
    (model) =>
      runFixture(async (f) => {
        f.behavior.facts = { ...original, model, width: 512, height: 512, orientation: 1 };
        const id = await f.propose();
        expect(
          await f.sources((s) => s.upload(owner, 'asset_1', id, upload(text('an HDR square'))))
        ).toMatchObject(rejected('unsupported-source-model'));
      })
  );

  it('caps gain-map temporary pictures at 16 megapixels', () =>
    runFixture(async (f) => {
      const gainMap = { ...original, model: 'gain-map-iso-jpeg', mimeType: 'image/jpeg' };
      f.behavior.facts = { ...gainMap, width: 4096, height: 4096 };
      expect(await f.send(await f.propose('at-limit'))).toMatchObject({
        candidate: { status: 'awaiting-crop' },
      });
      f.behavior.facts = { ...gainMap, width: 4096, height: 4097 };
      expect(await f.send(await f.propose('over-limit'))).toMatchObject(rejected('geometry-limit'));
    }));

  it('never makes a Source from a temporary picture that is sent again as one', () =>
    runFixture(async (f) => {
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
    }));

  it('takes a longer animated HDR upload when the configured ceiling allows it', () =>
    runFixture(
      async (f) => {
        f.behavior.facts = animated(512, 190);
        expect(await f.send(await f.propose('longest'))).toMatchObject({
          candidate: { status: 'awaiting-crop' },
        });
        f.behavior.facts = animated(512, 191);
        expect(await f.send(await f.propose('longer'))).toMatchObject(rejected('geometry-limit'));
      },
      {
        animationLimits: {
          maxAnimationFrames: 10000,
          maxAnimationPixels: 50000000,
          hdrAnimation: { maxAnimationFrames: 190, maxAnimationPixels: 50000000 },
        },
      }
    ));

  it('clamps caller animation limits to the HDR crop ceiling when inspecting temporary uploads', () =>
    runFixture(
      async (f) => {
        const id = await f.propose();
        await f.send(id);
        expect(f.inspectOptions).toEqual([
          { animationLimits: { maxAnimationFrames: 95, maxAnimationPixels: 25000000 } },
        ]);
      },
      { animationLimits: { maxAnimationFrames: 10000, maxAnimationPixels: 50000000 } }
    ));

  it.each([
    { name: 'more than 95 frames at small dimensions', size: 128, frames: 96 },
    { name: 'more than 25 million animated pixels within 95 frames', size: 540, frames: 90 },
  ])('refuses an animated HDR upload with $name as a geometry limit', ({ size, frames }) =>
    runFixture(async (f) => {
      f.behavior.facts = animated(size, frames);
      const id = await f.propose();
      expect(await f.send(id)).toMatchObject(rejected('geometry-limit'));
    })
  );

  it('refuses a non-HDR animated upload over 95 frames as an unsupported model rather than a geometry limit', () =>
    runFixture(
      async (f) => {
        f.behavior.facts = {
          ...original,
          model: 'animated-sdr-webp',
          mimeType: 'image/webp',
          width: 512,
          height: 512,
          animation: { frames: 120, loop: 0, delaysMs: Array.from({ length: 120 }, () => 40) },
        };
        const id = await f.propose();
        expect(await f.send(id)).toMatchObject(rejected('unsupported-source-model'));
      },
      { supported: false }
    ));
});
