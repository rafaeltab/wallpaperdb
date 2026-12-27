import { createHash } from 'node:crypto';
import { Effect, Layer, ManagedRuntime } from 'effect';
import sharp from 'sharp';
import { afterEach, describe, expect, it } from 'vitest';
import { gamma22SrgbProfile } from '../src/adapters/image/index.js';
import { supplementaryInspectorLayer } from '../src/adapters/inspection/index.js';
import { nativeWorkLayer } from '../src/adapters/native/index.js';
import { createStagedByteBudget, renditionProcessorLayer } from '../src/adapters/sources/index.js';
import { SupplementaryInspector } from '../src/capabilities/inspection/index.js';
import {
  MaterializedBytes,
  RenditionProcessor,
  SourceBytes,
  type SourceBytesPort,
  type SourceFacts,
  SourceFailure,
} from '../src/capabilities/sources/index.js';
import { controlledMaterializedBytes } from './fixtures/controlled-sources.js';
import {
  compareAppearance,
  cropCenter,
  decodeTransfer,
  encodeTransfer,
  hdrChart,
  mapColor,
  type Raster,
  resample,
} from './fixtures/hdr-color.js';
import {
  type Chart,
  createRuntime,
  drain,
  hdrScratchDir,
  job,
  removeHdrScratch,
} from './fixtures/hdr-processing.js';
import {
  decodeAnimatedAvif,
  decodeAvif,
  encodeAnimatedAvif,
  hdrToolchainDir,
} from './fixtures/hdr-tools.js';
import { referenceSrgb, sdrThresholds, srgbToRec2020Light } from './fixtures/sdr-tone.js';
import { drivenAdapterIntegrationTests } from './helpers/tags.js';

afterEach(removeHdrScratch);

const pqAlpha10: Chart = { transfer: 'pq', gamut: 'rec2020', bits: 10, alpha: true };

const hdr10Thresholds = {
  deltaEMean: 0.75,
  deltaEP95: 1.5,
  deltaEMax: 4,
  luminanceRelativeP95: 0.035,
  luminanceFloorNits: 0.025,
};

/** Builds a 2-frame animated HDR chart: frame 0 is the chart; frame 1 rolls the bottom half
 * horizontally and keeps the ordinary-white patch unchanged (verifying zero flicker). */
function animatedChartLights(alpha: boolean): readonly [Raster, Raster] {
  const frame0 = hdrChart(alpha);
  const data = new Float64Array(frame0.data);
  const { width, height } = frame0;
  for (let y = Math.floor(height / 2); y < height; y++) {
    for (let x = 0; x < width; x++) {
      const srcX = (x + 16) % width;
      const dst = (y * width + x) * 4;
      const src = (y * width + srcX) * 4;
      for (let ch = 0; ch < 4; ch++) data[dst + ch] = frame0.data[src + ch] ?? 0;
    }
  }
  return [frame0, { width, height, data }];
}

async function makeAnimatedPqFixture(
  options: {
    readonly transfer?: 'pq' | 'hlg';
    readonly irot?: 0 | 1 | 2 | 3;
    readonly repetitionCount?: 'infinite' | number;
    readonly frames?: readonly Raster[];
  } = {}
) {
  const transfer = options.transfer ?? 'pq';
  const lights = options.frames ?? animatedChartLights(true);
  const signals = lights.map((light) =>
    mapColor(light, (rgb) => encodeTransfer(transfer, 'rec2020', rgb))
  );
  const bytes = await encodeAnimatedAvif(signals, {
    primaries: 9,
    transfer: transfer === 'pq' ? 16 : 18,
    matrix: 0,
    bits: 10,
    alpha: true,
    fullRange: true,
    privateMetadata: true,
    timescale: 10,
    durations: [3, 7],
    repetitionCount: options.repetitionCount ?? 'infinite',
    ...(options.irot === undefined ? {} : { irot: options.irot }),
  });
  return { bytes, lights };
}

async function decodeGamma22WebpFrames(bytes: Buffer): Promise<Raster[]> {
  const meta = await sharp(bytes, { animated: true }).metadata();
  const pages = meta.pages ?? 1;
  const width = meta.width ?? 0;
  const height = meta.pageHeight ?? meta.height ?? 0;
  const { data } = await sharp(bytes, { animated: true })
    .keepIccProfile()
    .ensureAlpha()
    .raw()
    .toBuffer({
      resolveWithObject: true,
    });
  const frames: Raster[] = [];
  for (let page = 0; page < pages; page++) {
    const out = new Float64Array(width * height * 4);
    const start = page * width * height * 4;
    for (let i = 0; i < out.length; i += 4) {
      for (let c = 0; c < 3; c++) out[i + c] = ((data[start + i + c] ?? 0) / 255) ** 2.2;
      out[i + 3] = (data[start + i + 3] ?? 0) / 255;
    }
    frames.push({ width, height, data: out });
  }
  return frames;
}

const linearSrgbFromGamma22 = (raster: Raster): Raster =>
  mapColor(raster, (rgb) => {
    const s = rgb.map((v) => (v <= 0.0031308 ? 12.92 * v : 1.055 * v ** (1 / 2.4) - 0.055)) as [
      number,
      number,
      number,
    ];
    return s;
  });

describe(
  'animated PQ AVIF inspection and rendition processing',
  drivenAdapterIntegrationTests,
  () => {
    it('scans alpha across every animated PQ AVIF frame and marks over-limit sequences uninspectable', async () => {
      // Frame 0 is fully opaque; only frame 1 introduces fractional alpha.
      const opaque0 = hdrChart(false);
      const fractional1 = hdrChart(true);
      const { bytes } = await makeAnimatedPqFixture({ frames: [opaque0, fractional1] });
      const sourceBytes: SourceBytesPort = {
        put: () => Effect.die('unused'),
        readCandidate: () => Effect.die('unused'),
        prepare: () => Effect.die('unused'),
        read: () =>
          Effect.succeed({
            bytes: (async function* () {
              yield bytes;
            })(),
            close: () => Effect.void,
            closed: Effect.void,
          }),
      };
      const facts: SourceFacts = {
        model: 'animated-hdr-pq-avif',
        mimeType: 'image/avif',
        width: 96,
        height: 64,
        hasAlpha: true,
        orientation: 1,
        animation: { frames: 2, loop: 0, delaysMs: [300, 700] },
        byteLength: bytes.length,
        digest: createHash('sha256').update(bytes).digest('hex'),
      };
      const native = nativeWorkLayer();
      const runtime = ManagedRuntime.make(
        supplementaryInspectorLayer({
          timeoutMs: 60000,
          hdrToolchainDir,
        }).pipe(Layer.provide(Layer.merge(native, Layer.succeed(SourceBytes, sourceBytes))))
      );
      try {
        const outcome = await runtime.runPromise(
          SupplementaryInspector.use((inspector) =>
            inspector.inspect({
              id: 'anim-sup',
              assetId: 'asset_anim',
              sourceId: 'anim',
              leaseId: 'lease',
              attempts: 1,
              facts,
            })
          )
        );
        expect(outcome).toEqual({
          kind: 'inspected',
          facts: {
            range: 'hdr',
            gamut: 'rec2020',
            depth: { kind: 'single', bits: 10 },
            alpha: 'fractional',
          },
        });
      } finally {
        await runtime.dispose();
      }

      const tightRuntime = ManagedRuntime.make(
        supplementaryInspectorLayer({
          timeoutMs: 60000,
          hdrToolchainDir,
          animationLimits: { maxAnimationFrames: 1, maxAnimationPixels: 50000000 },
        }).pipe(
          Layer.provide(Layer.merge(nativeWorkLayer(), Layer.succeed(SourceBytes, sourceBytes)))
        )
      );
      try {
        const overLimit = await tightRuntime.runPromise(
          SupplementaryInspector.use((inspector) =>
            inspector.inspect({
              id: 'anim-sup-limit',
              assetId: 'asset_anim',
              sourceId: 'anim',
              leaseId: 'lease',
              attempts: 1,
              facts,
            })
          )
        );
        expect(overLimit).toEqual({ kind: 'uninspectable' });
      } finally {
        await tightRuntime.dispose();
      }
    });

    async function orientedAnimatedFixture() {
      const { bytes } = await makeAnimatedPqFixture({ irot: 1, repetitionCount: 2 });
      const decodedSource = await decodeAnimatedAvif(bytes);
      const sourceLights = decodedSource.frames.map((frame) =>
        mapColor(frame, (rgb) => decodeTransfer('pq', 'rec2020', rgb))
      );
      const sourceFacts: Partial<SourceFacts> = {
        model: 'animated-hdr-pq-avif',
        width: 64,
        height: 96,
        orientation: 8,
        animation: { frames: 2, loop: 3, delaysMs: [300, 700] },
      };
      return { bytes, sourceLights, sourceFacts };
    }

    async function runProcessed(
      runtime: Awaited<ReturnType<typeof createRuntime>>['runtime'],
      input: Parameters<Parameters<typeof RenditionProcessor.use>[0]>[0] extends {
        process: (j: infer J) => unknown;
      }
        ? J
        : never
    ) {
      const res = await runtime.runPromise(RenditionProcessor.use((p) => p.process(input)));
      if (res.kind !== 'processed') throw new Error(res.kind);
      const out = await drain(res.bytes);
      await runtime.runPromise(res.close());
      return { facts: res.facts, bytes: out };
    }

    it('crops and resizes an oriented animated PQ AVIF while keeping HDR fidelity and timing', async () => {
      const { bytes, sourceLights, sourceFacts } = await orientedAnimatedFixture();
      const { runtime } = await createRuntime();
      try {
        const hdrRes = await runProcessed(runtime, {
          ...job(
            'anim-hdr',
            bytes,
            pqAlpha10,
            { width: 40, height: 40, framing: 'cover' },
            sourceFacts
          ),
          motion: 'animated',
        });
        expect(hdrRes.facts).toMatchObject({
          width: 40,
          height: 40,
          format: 'avif',
          motion: 'animated',
          range: 'hdr',
          gamut: 'rec2020',
          depth: { kind: 'single', bits: 10 },
          alpha: 'fractional',
          orientation: 1,
          animation: { frames: 2, loop: 3, delaysMs: [300, 700] },
        });
        expect(hdrRes.bytes.includes('HDR-FIXTURE-PRIVATE')).toBe(false);
        const decodedHdr = await decodeAnimatedAvif(hdrRes.bytes);
        expect(decodedHdr.frames).toHaveLength(2);
        for (let i = 0; i < 2; i++) {
          const ref = cropCenter(resample(sourceLights[i]!, 40, 60), 40, 40);
          const actual = mapColor(decodedHdr.frames[i]!, (rgb) =>
            decodeTransfer('pq', 'rec2020', rgb)
          );
          expect(compareAppearance(ref, actual, 'rec2020', hdr10Thresholds).failures).toEqual([]);
        }
      } finally {
        await runtime.dispose();
      }
    });

    it('extracts static frame 0 as HDR AVIF, 12-bit SDR AVIF, and 8-bit gamma-2.2 SDR WebP', async () => {
      const { bytes, sourceLights, sourceFacts } = await orientedAnimatedFixture();
      const { runtime } = await createRuntime();
      try {
        const staticHdr = await runProcessed(runtime, {
          ...job(
            'anim-static-hdr',
            bytes,
            pqAlpha10,
            { width: 64, height: 96, framing: 'proportional' },
            sourceFacts
          ),
          motion: 'static',
        });
        expect(staticHdr.facts).toMatchObject({
          width: 64,
          height: 96,
          motion: 'static',
          orientation: 1,
        });
        expect(staticHdr.facts.animation).toBeUndefined();
        const decodedStatic = await decodeAvif(staticHdr.bytes);
        expect(
          compareAppearance(
            sourceLights[0]!,
            mapColor(decodedStatic.signal, (rgb) => decodeTransfer('pq', 'rec2020', rgb)),
            'rec2020',
            hdr10Thresholds
          ).failures
        ).toEqual([]);

        const refSdr = srgbToRec2020Light(
          referenceSrgb(resample(sourceLights[0]!, 32, 48), 'rec2020')
        );
        const staticSdrAvif = await runProcessed(runtime, {
          ...job(
            'anim-static-sdr-avif',
            bytes,
            pqAlpha10,
            { width: 32, height: 48, framing: 'proportional' },
            sourceFacts
          ),
          path: 'hdr-to-sdr',
          motion: 'static',
          range: 'sdr',
          gamut: 'srgb',
          gamutOperation: 'convert',
          depth: { kind: 'single', bits: 12 },
        });
        expect(staticSdrAvif.facts).toMatchObject({
          width: 32,
          height: 48,
          format: 'avif',
          motion: 'static',
          range: 'sdr',
          depth: { kind: 'single', bits: 12 },
        });
        expect(staticSdrAvif.facts.animation).toBeUndefined();
        const decodedSdrStatic = await decodeAvif(staticSdrAvif.bytes);
        expect(
          compareAppearance(
            refSdr,
            srgbToRec2020Light(decodedSdrStatic.signal),
            'rec2020',
            sdrThresholds
          ).failures
        ).toEqual([]);

        const staticSdrWebp = await runProcessed(runtime, {
          ...job(
            'anim-static-sdr-webp',
            bytes,
            pqAlpha10,
            { width: 32, height: 48, framing: 'proportional' },
            sourceFacts
          ),
          path: 'hdr-to-sdr',
          format: 'webp',
          mimeType: 'image/webp',
          motion: 'static',
          range: 'sdr',
          gamut: 'srgb',
          gamutOperation: 'convert',
          depth: { kind: 'single', bits: 8 },
        });
        expect(staticSdrWebp.facts).toMatchObject({
          width: 32,
          height: 48,
          format: 'webp',
          motion: 'static',
          range: 'sdr',
          depth: { kind: 'single', bits: 8 },
        });
        expect(staticSdrWebp.facts.animation).toBeUndefined();
        const webpFrames = await decodeGamma22WebpFrames(staticSdrWebp.bytes);
        expect(webpFrames).toHaveLength(1);
        expect(
          compareAppearance(
            refSdr,
            srgbToRec2020Light(linearSrgbFromGamma22(webpFrames[0]!)),
            'rec2020',
            sdrThresholds
          ).failures
        ).toEqual([]);
      } finally {
        await runtime.dispose();
      }
    });

    it('tone-maps animated PQ AVIF to animated 12-bit sRGB AVIF with frame fidelity', async () => {
      const { bytes, sourceLights, sourceFacts } = await orientedAnimatedFixture();
      const { runtime } = await createRuntime();
      try {
        const sdrAvifRes = await runProcessed(runtime, {
          ...job(
            'anim-sdr-avif',
            bytes,
            pqAlpha10,
            { width: 32, height: 48, framing: 'proportional' },
            sourceFacts
          ),
          path: 'hdr-to-sdr',
          motion: 'animated',
          range: 'sdr',
          gamut: 'srgb',
          gamutOperation: 'convert',
          depth: { kind: 'single', bits: 12 },
        });
        expect(sdrAvifRes.facts).toMatchObject({
          width: 32,
          height: 48,
          format: 'avif',
          motion: 'animated',
          range: 'sdr',
          gamut: 'srgb',
          depth: { kind: 'single', bits: 12 },
          alpha: 'fractional',
          animation: { frames: 2, loop: 3, delaysMs: [300, 700] },
        });
        const decodedSdrAvif = await decodeAnimatedAvif(sdrAvifRes.bytes);
        for (let i = 0; i < 2; i++) {
          const refLight = srgbToRec2020Light(
            referenceSrgb(resample(sourceLights[i]!, 32, 48), 'rec2020')
          );
          const actLight = srgbToRec2020Light(decodedSdrAvif.frames[i]!);
          expect(compareAppearance(refLight, actLight, 'rec2020', sdrThresholds).failures).toEqual(
            []
          );
        }
      } finally {
        await runtime.dispose();
      }
    });

    it('tone-maps animated PQ AVIF to animated 8-bit gamma-2.2 WebP without cross-frame flicker', async () => {
      const { bytes, sourceLights, sourceFacts } = await orientedAnimatedFixture();
      const { runtime } = await createRuntime();
      try {
        const webpJob = (id: string, maxOutputBytes?: number) => ({
          ...job(
            id,
            bytes,
            pqAlpha10,
            { width: 32, height: 48, framing: 'proportional' },
            sourceFacts
          ),
          path: 'hdr-to-sdr' as const,
          format: 'webp' as const,
          mimeType: 'image/webp' as const,
          motion: 'animated' as const,
          range: 'sdr' as const,
          gamut: 'srgb' as const,
          gamutOperation: 'convert' as const,
          depth: { kind: 'single' as const, bits: 8 },
          ...(maxOutputBytes === undefined ? {} : { maxOutputBytes }),
        });
        const sdrWebpRes = await runProcessed(runtime, webpJob('anim-sdr-webp'));
        expect(sdrWebpRes.facts).toMatchObject({
          width: 32,
          height: 48,
          format: 'webp',
          mimeType: 'image/webp',
          motion: 'animated',
          range: 'sdr',
          gamut: 'srgb',
          depth: { kind: 'single', bits: 8 },
          alpha: 'fractional',
          orientation: 1,
          animation: { frames: 2, loop: 3, delaysMs: [300, 700] },
        });
        const meta = await sharp(sdrWebpRes.bytes, { animated: true }).metadata();
        expect(meta.icc?.equals(gamma22SrgbProfile())).toBe(true);
        const webpFrames = await decodeGamma22WebpFrames(sdrWebpRes.bytes);
        expect(webpFrames).toHaveLength(2);
        for (let i = 0; i < 2; i++) {
          const refLight = srgbToRec2020Light(
            referenceSrgb(resample(sourceLights[i]!, 32, 48), 'rec2020')
          );
          const actLight = srgbToRec2020Light(linearSrgbFromGamma22(webpFrames[i]!));
          expect(compareAppearance(refLight, actLight, 'rec2020', sdrThresholds).failures).toEqual(
            []
          );
        }
        for (let y = 0; y < 48; y++)
          for (let x = 0; x < 12; x++) {
            const idx = (y * 32 + x) * 4;
            expect(webpFrames[0]!.data.subarray(idx, idx + 4)).toEqual(
              webpFrames[1]!.data.subarray(idx, idx + 4)
            );
          }

        const limited = await runtime.runPromise(
          RenditionProcessor.use((p) =>
            p.process(webpJob('anim-sdr-webp-cap', Math.floor(sdrWebpRes.bytes.length * 0.6)))
          )
        );
        expect(limited).toEqual({ kind: 'output-limit-exceeded' });
      } finally {
        await runtime.dispose();
      }
    });

    it('rejects animated HDR AVIF processing with capacity bound and zero leak when extra frame staging exceeds budget', async () => {
      const { bytes, sourceFacts } = await orientedAnimatedFixture();
      const stagingDir = await hdrScratchDir('hdr-anim-budget-');
      // Large enough for initial hdrAvifScratchBytes + maxOutputBytes, too small for frame 1's PNG estimate.
      const budget = createStagedByteBudget(bytes.length + 250_000);
      const sourceBytes: SourceBytesPort = {
        put: () => Effect.die('unused'),
        readCandidate: () => Effect.die('unused'),
        prepare: () => Effect.die('unused'),
        read: () =>
          Effect.succeed({
            bytes: (async function* () {
              yield bytes;
            })(),
            close: () => Effect.void,
            closed: Effect.void,
          }),
      };
      const runtime = ManagedRuntime.make(
        renditionProcessorLayer({
          timeoutMs: 60000,
          stagingDir,
          stagedBudget: budget,
          hdrToolchainDir,
        }).pipe(
          Layer.provide(
            Layer.mergeAll(
              nativeWorkLayer(),
              Layer.succeed(SourceBytes, sourceBytes),
              Layer.succeed(MaterializedBytes, controlledMaterializedBytes(new Map()))
            )
          )
        )
      );
      try {
        const failed = await runtime.runPromise(
          RenditionProcessor.use((p) =>
            p
              .process({
                ...job(
                  'anim-budget',
                  bytes,
                  pqAlpha10,
                  { width: 40, height: 40, framing: 'cover' },
                  sourceFacts
                ),
                motion: 'animated',
                maxOutputBytes: 4096,
              })
              .pipe(Effect.flip)
          )
        );
        expect(failed).toBeInstanceOf(SourceFailure);
        expect(failed.bound).toBe('capacity');
        expect(budget.usedBytes()).toBe(0);
      } finally {
        await runtime.dispose();
      }
    });
  }
);
