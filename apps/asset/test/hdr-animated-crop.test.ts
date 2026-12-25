import { createHash } from 'node:crypto';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Effect, Layer, ManagedRuntime } from 'effect';
import { afterEach, describe, expect, it } from 'vitest';
import { nativeWorkLayer } from '../src/adapters/native/index.js';
import { createStagedByteBudget, pictureCropLayer } from '../src/adapters/sources/index.js';
import {
  PictureCrop,
  type PictureCropRegion,
  type SourceFacts,
} from '../src/capabilities/sources/index.js';
import {
  compareAppearance,
  cropSquare,
  decodeTransfer,
  encodeTransfer,
  hdrChart,
  mapColor,
  type Raster,
  resample,
} from './fixtures/hdr-color.js';
import { decodeAnimatedAvif, encodeAnimatedAvif, hdrToolchainDir } from './fixtures/hdr-tools.js';
import { drivenAdapterIntegrationTests } from './helpers/tags.js';

const scratch: string[] = [];
afterEach(async () => {
  await Promise.all(scratch.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

const hdr10Thresholds = {
  deltaEMean: 0.75,
  deltaEP95: 1.5,
  deltaEMax: 4,
  luminanceRelativeP95: 0.035,
  luminanceFloorNits: 0.025,
};

async function cropper(maxAnimationFrames = 10000, maxAnimationPixels = 50000000) {
  const stagingDir = await mkdtemp(join(tmpdir(), 'hdr-anim-crop-'));
  scratch.push(stagingDir);
  const stagedBudget = createStagedByteBudget(268435456);
  const runtime = ManagedRuntime.make(
    pictureCropLayer({
      timeoutMs: 60000,
      stagedBudget,
      stagingDir,
      hdrToolchainDir,
      animationLimits: { maxAnimationFrames, maxAnimationPixels },
    }).pipe(Layer.provide(nativeWorkLayer()))
  );
  return { runtime, stagingDir, stagedBudget };
}

function makeNoisyFrame(width: number, height: number, seed: number): Raster {
  const data = new Float64Array(width * height * 4);
  let state = seed >>> 0;
  const next = () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 0xffffffff;
  };
  for (let i = 0; i < data.length; i += 4) {
    data[i] = next();
    data[i + 1] = next();
    data[i + 2] = next();
    data[i + 3] = 0.25 + 0.75 * next();
  }
  return { width, height, data };
}

const fullSquare: PictureCropRegion = { x: 0, y: 0, width: 1, height: 1 };
const quarter: PictureCropRegion = { x: 0.25, y: 0.125, width: 0.5, height: 0.75 };

describe('native animated PQ picture crop', drivenAdapterIntegrationTests, () => {
  it('crops every frame to the canonical square, keeping timing, loop, alpha, and fidelity', async () => {
    const frame0 = hdrChart(true);
    const data1 = new Float64Array(frame0.data);
    for (let y = 32; y < 64; y++)
      for (let x = 0; x < 96; x++)
        for (let c = 0; c < 4; c++)
          data1[(y * 96 + x) * 4 + c] = frame0.data[(y * 96 + ((x + 16) % 96)) * 4 + c] ?? 0;
    const signals = [frame0, { width: 96, height: 64, data: data1 }].map((light) =>
      mapColor(light, (rgb) => encodeTransfer('pq', 'rec2020', rgb))
    );
    const body = await encodeAnimatedAvif(signals, {
      primaries: 9,
      transfer: 16,
      matrix: 0,
      bits: 10,
      alpha: true,
      privateMetadata: true,
      timescale: 10,
      durations: [3, 7],
      repetitionCount: 'infinite',
    });
    const sourceDecoded = await decodeAnimatedAvif(body);
    const sourceLights = sourceDecoded.frames.map((frame) =>
      mapColor(frame, (rgb) => decodeTransfer('pq', 'rec2020', rgb))
    );
    const sourceFacts: SourceFacts = {
      model: 'animated-hdr-pq-avif',
      mimeType: 'image/avif',
      width: 96,
      height: 64,
      hasAlpha: true,
      orientation: 1,
      animation: { frames: 2, loop: 0, delaysMs: [300, 700] },
      byteLength: body.length,
      digest: createHash('sha256').update(body).digest('hex'),
    };

    const { runtime, stagingDir, stagedBudget } = await cropper();
    try {
      const result = await runtime.runPromise(
        PictureCrop.use((port) =>
          port.crop({
            bytes: (async function* () {
              yield body;
            })(),
            facts: sourceFacts,
            region: quarter,
            size: 512,
            maxOutputBytes: 5242880,
          })
        )
      );
      if (result.kind !== 'cropped') throw new Error(`Expected cropped, got ${result.kind}`);
      expect(result.facts).toEqual({
        model: 'animated-hdr-pq-avif',
        mimeType: 'image/avif',
        width: 512,
        height: 512,
        hasAlpha: true,
        orientation: 1,
        animation: { frames: 2, loop: 0, delaysMs: [300, 700] },
        byteLength: result.bytes.length,
        digest: createHash('sha256').update(result.bytes).digest('hex'),
      });
      const output = Buffer.from(result.bytes);
      expect(output.includes('HDR-FIXTURE-PRIVATE')).toBe(false);
      const decoded = await decodeAnimatedAvif(output);
      expect(decoded.info).toContain('Transfer Char. : 16');
      expect(decoded.info).toContain('Color Primaries: 9');
      expect(decoded.info).toContain('Repeat Count   : Infinite');
      expect(decoded.frames).toHaveLength(2);
      for (let i = 0; i < 2; i++) {
        const ref = resample(cropSquare(sourceLights[i]!, 24, 8, 48), 512, 512);
        const actual = mapColor(decoded.frames[i]!, (rgb) => decodeTransfer('pq', 'rec2020', rgb));
        expect(compareAppearance(ref, actual, 'rec2020', hdr10Thresholds).failures).toEqual([]);
      }
      expect(stagedBudget.usedBytes()).toBe(0);
      expect(await readdir(stagingDir)).toEqual([]);
    } finally {
      await runtime.dispose();
    }
  });

  it('fits an oversized animated PQ crop within maxOutputBytes while preserving duration and speed', async () => {
    const frames = [1, 2, 3, 4].map((seed) => makeNoisyFrame(64, 64, seed));
    const body = await encodeAnimatedAvif(frames, {
      primaries: 9,
      transfer: 16,
      matrix: 0,
      bits: 10,
      alpha: true,
      timescale: 1000,
      durations: [100, 100, 100, 100],
      repetitionCount: 1,
    });
    const sourceFacts: SourceFacts = {
      model: 'animated-hdr-pq-avif',
      mimeType: 'image/avif',
      width: 64,
      height: 64,
      hasAlpha: true,
      orientation: 1,
      animation: { frames: 4, loop: 2, delaysMs: [100, 100, 100, 100] },
      byteLength: body.length,
      digest: createHash('sha256').update(body).digest('hex'),
    };

    const { runtime, stagingDir, stagedBudget } = await cropper();
    try {
      // First measure lossless output size at 64x64, then require a tighter cap that forces reduction.
      const lossless = await runtime.runPromise(
        PictureCrop.use((port) =>
          port.crop({
            bytes: (async function* () {
              yield body;
            })(),
            facts: sourceFacts,
            region: fullSquare,
            size: 64,
            maxOutputBytes: 5242880,
          })
        )
      );
      if (lossless.kind !== 'cropped') throw new Error(lossless.kind);
      const tightLimit = Math.floor(lossless.bytes.length * 0.75);

      const fitted = await runtime.runPromise(
        PictureCrop.use((port) =>
          port.crop({
            bytes: (async function* () {
              yield body;
            })(),
            facts: sourceFacts,
            region: fullSquare,
            size: 64,
            maxOutputBytes: tightLimit,
          })
        )
      );
      if (fitted.kind !== 'cropped') throw new Error(`Expected fitted crop, got ${fitted.kind}`);
      expect(fitted.bytes.length).toBeLessThanOrEqual(tightLimit);
      expect(fitted.facts.animation?.loop).toBe(2);
      expect(fitted.facts.animation?.frames).toBeGreaterThanOrEqual(2);
      const totalDuration = fitted.facts.animation?.delaysMs.reduce((a, b) => a + b, 0);
      expect(totalDuration).toBe(400);

      // An impossibly small limit fails cleanly as output-limit-exceeded.
      const tooSmall = await runtime.runPromise(
        PictureCrop.use((port) =>
          port.crop({
            bytes: (async function* () {
              yield body;
            })(),
            facts: sourceFacts,
            region: fullSquare,
            size: 64,
            maxOutputBytes: 500,
          })
        )
      );
      expect(tooSmall).toEqual({ kind: 'output-limit-exceeded' });
      expect(stagedBudget.usedBytes()).toBe(0);
      expect(await readdir(stagingDir)).toEqual([]);
    } finally {
      await runtime.dispose();
    }
  });

  it('thins frames on upscaled crops to stay within maxAnimationPixels while preserving total duration', async () => {
    const frames = [1, 2, 3, 4].map((seed) => makeNoisyFrame(64, 64, seed));
    const body = await encodeAnimatedAvif(frames, {
      primaries: 9,
      transfer: 16,
      matrix: 0,
      bits: 10,
      alpha: true,
      timescale: 1000,
      durations: [100, 100, 100, 100],
      repetitionCount: 1,
    });
    const sourceFacts: SourceFacts = {
      model: 'animated-hdr-pq-avif',
      mimeType: 'image/avif',
      width: 64,
      height: 64,
      hasAlpha: true,
      orientation: 1,
      animation: { frames: 4, loop: 2, delaysMs: [100, 100, 100, 100] },
      byteLength: body.length,
      digest: createHash('sha256').update(body).digest('hex'),
    };

    // Input (4 * 64 * 64 = 16,384) fits, but 4 upscaled 512x512 frames exceed 2 * 512 * 512.
    const { runtime, stagingDir, stagedBudget } = await cropper(10000, 2 * 512 * 512);
    try {
      const result = await runtime.runPromise(
        PictureCrop.use((port) =>
          port.crop({
            bytes: (async function* () {
              yield body;
            })(),
            facts: sourceFacts,
            region: fullSquare,
            size: 512,
            maxOutputBytes: 5242880,
          })
        )
      );
      if (result.kind !== 'cropped') throw new Error(`Expected cropped, got ${result.kind}`);
      expect(result.facts.animation).toEqual({
        frames: 2,
        loop: 2,
        delaysMs: [200, 200],
      });
      expect(result.facts.animation!.frames * 512 * 512).toBeLessThanOrEqual(2 * 512 * 512);
      expect(stagedBudget.usedBytes()).toBe(0);
      expect(await readdir(stagingDir)).toEqual([]);
    } finally {
      await runtime.dispose();
    }

    // When maxAnimationPixels cannot hold even 2 output frames, crop returns output-limit-exceeded.
    const tooTight = await cropper(10000, 512 * 512);
    try {
      const result = await tooTight.runtime.runPromise(
        PictureCrop.use((port) =>
          port.crop({
            bytes: (async function* () {
              yield body;
            })(),
            facts: sourceFacts,
            region: fullSquare,
            size: 512,
            maxOutputBytes: 5242880,
          })
        )
      );
      expect(result).toEqual({ kind: 'output-limit-exceeded' });
      expect(tooTight.stagedBudget.usedBytes()).toBe(0);
    } finally {
      await tooTight.runtime.dispose();
    }
  });

  it('rejects animated HLG and sequences exceeding animation limits', async () => {
    const { runtime } = await cropper(2);
    try {
      const baseFacts: SourceFacts = {
        model: 'animated-hdr-pq-avif',
        mimeType: 'image/avif',
        width: 64,
        height: 64,
        hasAlpha: true,
        orientation: 1,
        animation: { frames: 3, loop: 0, delaysMs: [100, 100, 100] },
        byteLength: 100,
        digest: 'a'.repeat(64),
      };
      expect(
        await runtime.runPromise(
          PictureCrop.use((port) => Effect.succeed(port.supports(baseFacts)))
        )
      ).toBe(false);
      expect(
        await runtime.runPromise(
          PictureCrop.use((port) =>
            Effect.succeed(port.supports({ ...baseFacts, model: 'animated-hdr-hlg-avif' }))
          )
        )
      ).toBe(false);
    } finally {
      await runtime.dispose();
    }
  });
});
