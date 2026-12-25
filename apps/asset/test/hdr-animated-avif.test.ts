import { createHash } from 'node:crypto';
import { Readable } from 'node:stream';
import { Effect, Layer, ManagedRuntime } from 'effect';
import sharp from 'sharp';
import { afterEach, describe, expect, it } from 'vitest';
import { supplementaryInspectorLayer } from '../src/adapters/inspection/index.js';
import { gamma22SrgbProfile, nativeWorkLayer } from '../src/adapters/native/index.js';
import { hdrAvifInspection } from '../src/adapters/sources/hdr-inspection.js';
import { createStagedByteBudget } from '../src/adapters/sources/index.js';
import { SupplementaryInspector } from '../src/capabilities/inspection/index.js';
import {
  initialSourcePolicies,
  RenditionProcessor,
  SourceBytes,
  type SourceBytesPort,
  type SourceFacts,
} from '../src/capabilities/sources/index.js';
import {
  compareAppearance,
  cropCenter,
  decodeTransfer,
  encodeTransfer,
  hdrChart,
  mapColor,
  type Raster,
  resample,
  turnAndMirror,
} from './fixtures/hdr-color.js';
import {
  type Chart,
  createRuntime,
  drain,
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
    it('admits animated PQ AVIF at mandatory inspection, rejects animated HLG and over-limit sequences', async () => {
      const { bytes: pqBytes } = await makeAnimatedPqFixture({ repetitionCount: 2 });
      const { bytes: hlgBytes } = await makeAnimatedPqFixture({ transfer: 'hlg' });
      const store = new Map([
        ['pq', pqBytes],
        ['hlg', hlgBytes],
      ]);
      const budget = createStagedByteBudget(64 * 1024 * 1024);
      const inspect = await Effect.runPromise(
        hdrAvifInspection({
          hdrToolchainDir,
          stagedBudget: budget,
          claim: () => () => undefined,
          get: async (key) => Readable.from([store.get(key) ?? Buffer.alloc(0)]),
        })
      );
      const admission = {
        ...initialSourcePolicies.wallpaper.admission,
        sourceModels: [
          ...initialSourcePolicies.wallpaper.admission.sourceModels,
          'animated-hdr-pq-avif',
        ],
      };
      expect(
        await Effect.runPromise(inspect(initialSourcePolicies.wallpaper.admission, 'pq'))
      ).toEqual({
        kind: 'rejected',
        reason: 'unsupported-source-model',
      });
      const admitted = await Effect.runPromise(inspect(admission, 'pq'));
      expect(admitted).toEqual({
        kind: 'verified',
        facts: {
          model: 'animated-hdr-pq-avif',
          mimeType: 'image/avif',
          width: 96,
          height: 64,
          hasAlpha: true,
          orientation: 1,
          animation: { frames: 2, loop: 3, delaysMs: [300, 700] },
          digest: createHash('sha256').update(pqBytes).digest('hex'),
          byteLength: pqBytes.length,
        },
      });
      expect(await Effect.runPromise(inspect(admission, 'hlg'))).toEqual({
        kind: 'rejected',
        reason: 'unsupported-source-model',
      });

      const tightInspect = await Effect.runPromise(
        hdrAvifInspection({
          hdrToolchainDir,
          animationLimits: { maxAnimationFrames: 1, maxAnimationPixels: 50000000 },
          stagedBudget: budget,
          claim: () => () => undefined,
          get: async (key) => Readable.from([store.get(key) ?? Buffer.alloc(0)]),
        })
      );
      expect(await Effect.runPromise(tightInspect(admission, 'pq'))).toEqual({
        kind: 'rejected',
        reason: 'geometry-limit',
      });
    });

    it('scans alpha across every animated PQ AVIF frame at supplementary inspection', async () => {
      // Frame 0 is fully opaque; only frame 1 introduces fractional alpha.
      const opaque0 = hdrChart(false);
      const fractional1 = hdrChart(true);
      const { bytes } = await makeAnimatedPqFixture({ frames: [opaque0, fractional1] });
      const sourceBytes: SourceBytesPort = {
        put: () => Effect.die('unused'),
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
              facts: {
                model: 'animated-hdr-pq-avif',
                mimeType: 'image/avif',
                width: 96,
                height: 64,
                hasAlpha: true,
                orientation: 1,
                animation: { frames: 2, loop: 0, delaysMs: [300, 700] },
                byteLength: bytes.length,
                digest: createHash('sha256').update(bytes).digest('hex'),
              },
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
    });

    it('resizes animated PQ AVIF, extracts a static frame, and writes animated SDR AVIF & WebP', async () => {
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

      const { runtime } = await createRuntime();
      try {
        // 1. Animated HDR AVIF cover crop (40x40)
        const hdrRes = await runtime.runPromise(
          RenditionProcessor.use((p) =>
            p.process({
              ...job(
                'anim-hdr',
                bytes,
                pqAlpha10,
                { width: 40, height: 40, framing: 'cover' },
                sourceFacts
              ),
              motion: 'animated',
            })
          )
        );
        if (hdrRes.kind !== 'processed') throw new Error(hdrRes.kind);
        const hdrBytes = await drain(hdrRes.bytes);
        await runtime.runPromise(hdrRes.close());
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
        expect(hdrBytes.includes('HDR-FIXTURE-PRIVATE')).toBe(false);
        const decodedHdr = await decodeAnimatedAvif(hdrBytes);
        expect(decodedHdr.frames).toHaveLength(2);
        for (let i = 0; i < 2; i++) {
          const ref = cropCenter(resample(sourceLights[i]!, 40, 60), 40, 40);
          const actual = mapColor(decodedHdr.frames[i]!, (rgb) =>
            decodeTransfer('pq', 'rec2020', rgb)
          );
          expect(compareAppearance(ref, actual, 'rec2020', hdr10Thresholds).failures).toEqual([]);
        }

        // 2. Static frame-0 extraction at exact displayed size
        const staticRes = await runtime.runPromise(
          RenditionProcessor.use((p) =>
            p.process({
              ...job(
                'anim-static',
                bytes,
                pqAlpha10,
                { width: 64, height: 96, framing: 'proportional' },
                sourceFacts
              ),
              motion: 'static',
            })
          )
        );
        if (staticRes.kind !== 'processed') throw new Error(staticRes.kind);
        const staticBytes = await drain(staticRes.bytes);
        await runtime.runPromise(staticRes.close());
        expect(staticRes.facts).toMatchObject({
          width: 64,
          height: 96,
          motion: 'static',
          orientation: 1,
        });
        expect(staticRes.facts.animation).toBeUndefined();
        const decodedStatic = await decodeAvif(staticBytes);
        expect(
          compareAppearance(
            sourceLights[0]!,
            mapColor(decodedStatic.signal, (rgb) => decodeTransfer('pq', 'rec2020', rgb)),
            'rec2020',
            hdr10Thresholds
          ).failures
        ).toEqual([]);

        // 3. Animated 12-bit SDR AVIF
        const sdrAvifRes = await runtime.runPromise(
          RenditionProcessor.use((p) =>
            p.process({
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
            })
          )
        );
        if (sdrAvifRes.kind !== 'processed') throw new Error(sdrAvifRes.kind);
        const sdrAvifBytes = await drain(sdrAvifRes.bytes);
        await runtime.runPromise(sdrAvifRes.close());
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
        const decodedSdrAvif = await decodeAnimatedAvif(sdrAvifBytes);
        for (let i = 0; i < 2; i++) {
          const refLight = srgbToRec2020Light(
            referenceSrgb(resample(sourceLights[i]!, 32, 48), 'rec2020')
          );
          const actLight = srgbToRec2020Light(decodedSdrAvif.frames[i]!);
          expect(compareAppearance(refLight, actLight, 'rec2020', sdrThresholds).failures).toEqual(
            []
          );
        }

        // 4. Animated 8-bit SDR WebP (Profile picture display path)
        const sdrWebpRes = await runtime.runPromise(
          RenditionProcessor.use((p) =>
            p.process({
              ...job(
                'anim-sdr-webp',
                bytes,
                pqAlpha10,
                { width: 32, height: 48, framing: 'proportional' },
                sourceFacts
              ),
              path: 'hdr-to-sdr',
              format: 'webp',
              mimeType: 'image/webp',
              motion: 'animated',
              range: 'sdr',
              gamut: 'srgb',
              gamutOperation: 'convert',
              depth: { kind: 'single', bits: 8 },
            })
          )
        );
        if (sdrWebpRes.kind !== 'processed') throw new Error(sdrWebpRes.kind);
        const sdrWebpBytes = await drain(sdrWebpRes.bytes);
        await runtime.runPromise(sdrWebpRes.close());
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
        const meta = await sharp(sdrWebpBytes, { animated: true }).metadata();
        expect(meta.icc?.equals(gamma22SrgbProfile())).toBe(true);
        const webpFrames = await decodeGamma22WebpFrames(sdrWebpBytes);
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
        // Unchanged pixels on the non-rolled side stay identical across frames (zero exposure flicker).
        for (let y = 0; y < 48; y++)
          for (let x = 0; x < 12; x++) {
            const idx = (y * 32 + x) * 4;
            expect(webpFrames[0]!.data.subarray(idx, idx + 4)).toEqual(
              webpFrames[1]!.data.subarray(idx, idx + 4)
            );
          }
        // Verify orientation helper stays exercised: turned upright matches decoder orientation.
        expect(turnAndMirror(animatedChartLights(true)[0], 1, 'none').width).toBe(64);
      } finally {
        await runtime.dispose();
      }
    });
  }
);
