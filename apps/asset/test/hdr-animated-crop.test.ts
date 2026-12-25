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

const avif8Thresholds = {
  deltaEMean: 1.5,
  deltaEP95: 3,
  deltaEMax: 8,
  luminanceRelativeP95: 0.08,
  luminanceFloorNits: 0.1,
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

function makeSmoothFrame(width: number, height: number, phase: number): Raster {
  const data = new Float64Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 4;
      data[i] = ((x + phase) % width) / width;
      data[i + 1] = y / height;
      data[i + 2] = 0.25 + 0.5 * ((x + y) / (width + height));
      data[i + 3] = 0.5 + 0.5 * (x / width);
    }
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

  it('fits an oversized crop via q98 and short-frame merging while keeping avif-8 fidelity and refuses when it cannot', async () => {
    const frames = [1, 2, 3, 4, 5, 6].map((seed) => makeNoisyFrame(64, 64, seed));
    const body = await encodeAnimatedAvif(frames, {
      primaries: 9,
      transfer: 16,
      matrix: 0,
      bits: 10,
      alpha: true,
      timescale: 1000,
      durations: [25, 25, 25, 25, 25, 25],
      repetitionCount: 1,
    });
    const sourceDecoded = await decodeAnimatedAvif(body);
    const sourceLights = sourceDecoded.frames.map((frame) =>
      mapColor(frame, (rgb) => decodeTransfer('pq', 'rec2020', rgb))
    );
    const sourceFacts: SourceFacts = {
      model: 'animated-hdr-pq-avif',
      mimeType: 'image/avif',
      width: 64,
      height: 64,
      hasAlpha: true,
      orientation: 1,
      animation: { frames: 6, loop: 2, delaysMs: [25, 25, 25, 25, 25, 25] },
      byteLength: body.length,
      digest: createHash('sha256').update(body).digest('hex'),
    };

    const { runtime, stagingDir, stagedBudget } = await cropper();
    try {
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
      // Half the lossless size forces frame-rate reduction (40ms/50ms plan: 3 frames of 50ms) and/or q98.
      const tightLimit = Math.floor(lossless.bytes.length * 0.55);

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
      expect(fitted.facts.animation).toEqual({
        frames: 3,
        loop: 2,
        delaysMs: [50, 50, 50],
      });
      const decodedFitted = await decodeAnimatedAvif(fitted.bytes);
      expect(decodedFitted.frames).toHaveLength(3);
      for (const [keptPosition, sourceIndex] of [0, 2, 4].entries()) {
        const actual = mapColor(decodedFitted.frames[keptPosition]!, (rgb) =>
          decodeTransfer('pq', 'rec2020', rgb)
        );
        expect(
          compareAppearance(sourceLights[sourceIndex]!, actual, 'rec2020', avif8Thresholds).failures
        ).toEqual([]);
      }

      // A cap too small for q98 on the 50ms plan refuses cleanly instead of degrading below q98.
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

  it('merges only short frames on upscaled crops to stay within maxAnimationPixels and refuses slow frames', async () => {
    const frames = [1, 2, 3, 4].map((seed) => makeNoisyFrame(64, 64, seed));
    const shortBody = await encodeAnimatedAvif(frames, {
      primaries: 9,
      transfer: 16,
      matrix: 0,
      bits: 10,
      alpha: true,
      timescale: 1000,
      durations: [25, 25, 25, 25],
      repetitionCount: 1,
    });
    const slowBody = await encodeAnimatedAvif(frames, {
      primaries: 9,
      transfer: 16,
      matrix: 0,
      bits: 10,
      alpha: true,
      timescale: 1000,
      durations: [100, 100, 100, 100],
      repetitionCount: 1,
    });
    const factsFor = (body: Buffer, delaysMs: number[]): SourceFacts => ({
      model: 'animated-hdr-pq-avif',
      mimeType: 'image/avif',
      width: 64,
      height: 64,
      hasAlpha: true,
      orientation: 1,
      animation: { frames: 4, loop: 2, delaysMs },
      byteLength: body.length,
      digest: createHash('sha256').update(body).digest('hex'),
    });

    // 4 upscaled 512x512 frames exceed 2 * 512 * 512; 25ms frames coalesce to [50, 50],
    // whereas 100ms frames are already >= 50ms and refuse cleanly.
    const { runtime, stagingDir, stagedBudget } = await cropper(10000, 2 * 512 * 512);
    try {
      const merged = await runtime.runPromise(
        PictureCrop.use((port) =>
          port.crop({
            bytes: (async function* () {
              yield shortBody;
            })(),
            facts: factsFor(shortBody, [25, 25, 25, 25]),
            region: fullSquare,
            size: 512,
            maxOutputBytes: 5242880,
          })
        )
      );
      if (merged.kind !== 'cropped') throw new Error(`Expected cropped, got ${merged.kind}`);
      expect(merged.facts.animation).toEqual({
        frames: 2,
        loop: 2,
        delaysMs: [50, 50],
      });
      expect(merged.facts.animation!.frames * 512 * 512).toBeLessThanOrEqual(2 * 512 * 512);

      const refused = await runtime.runPromise(
        PictureCrop.use((port) =>
          port.crop({
            bytes: (async function* () {
              yield slowBody;
            })(),
            facts: factsFor(slowBody, [100, 100, 100, 100]),
            region: fullSquare,
            size: 512,
            maxOutputBytes: 5242880,
          })
        )
      );
      expect(refused).toEqual({ kind: 'output-limit-exceeded' });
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
              yield shortBody;
            })(),
            facts: factsFor(shortBody, [25, 25, 25, 25]),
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

  it('samples across the full sequence so a noisy start with a calm rest keeps all frames when it fits', async () => {
    const frames = Array.from({ length: 24 }, (_, index) =>
      index < 6 ? makeNoisyFrame(96, 96, index + 1) : makeSmoothFrame(96, 96, index * 2)
    );
    const durations = Array.from({ length: 24 }, () => 1);
    const body = await encodeAnimatedAvif(frames, {
      primaries: 9,
      transfer: 16,
      matrix: 0,
      bits: 10,
      alpha: true,
      timescale: 24,
      durations,
      repetitionCount: 'infinite',
    });
    const delaysMs = Array.from(
      { length: 24 },
      (_, index) => Math.round(((index + 1) * 1000) / 24) - Math.round((index * 1000) / 24)
    );
    const sourceFacts: SourceFacts = {
      model: 'animated-hdr-pq-avif',
      mimeType: 'image/avif',
      width: 96,
      height: 96,
      hasAlpha: true,
      orientation: 1,
      animation: { frames: 24, loop: 0, delaysMs },
      byteLength: body.length,
      digest: createHash('sha256').update(body).digest('hex'),
    };

    const { runtime, stagingDir, stagedBudget } = await cropper();
    try {
      const lossless = await runtime.runPromise(
        PictureCrop.use((port) =>
          port.crop({
            bytes: (async function* () {
              yield body;
            })(),
            facts: sourceFacts,
            region: fullSquare,
            size: 96,
            maxOutputBytes: 5242880,
          })
        )
      );
      if (lossless.kind !== 'cropped') throw new Error(lossless.kind);
      expect(lossless.facts.animation?.frames).toBe(24);

      // Tight cap just above the full 24-frame lossless size: sampling only the noisy first
      // quarter would project ~3x this size and falsely drop frames to the 12-frame 50ms plan.
      const tightCap = Math.ceil(lossless.bytes.length * 1.1);
      const fitted = await runtime.runPromise(
        PictureCrop.use((port) =>
          port.crop({
            bytes: (async function* () {
              yield body;
            })(),
            facts: sourceFacts,
            region: fullSquare,
            size: 96,
            maxOutputBytes: tightCap,
          })
        )
      );
      if (fitted.kind !== 'cropped') throw new Error(`Expected cropped, got ${fitted.kind}`);
      expect(fitted.bytes.length).toBeLessThanOrEqual(tightCap);
      expect(fitted.facts.animation?.frames).toBe(24);
      expect(stagedBudget.usedBytes()).toBe(0);
      expect(await readdir(stagingDir)).toEqual([]);
    } finally {
      await runtime.dispose();
    }
  });

  it('skips over-budget higher plans via sampling and still fits on the lowest plan', async () => {
    const frames = Array.from({ length: 24 }, (_, index) => makeNoisyFrame(64, 64, index + 100));
    const durations = Array.from({ length: 24 }, () => 1);
    const body = await encodeAnimatedAvif(frames, {
      primaries: 9,
      transfer: 16,
      matrix: 0,
      bits: 10,
      alpha: true,
      timescale: 24,
      durations,
      repetitionCount: 'infinite',
    });
    const delaysMs = Array.from(
      { length: 24 },
      (_, index) => Math.round(((index + 1) * 1000) / 24) - Math.round((index * 1000) / 24)
    );
    const sourceFacts: SourceFacts = {
      model: 'animated-hdr-pq-avif',
      mimeType: 'image/avif',
      width: 64,
      height: 64,
      hasAlpha: true,
      orientation: 1,
      animation: { frames: 24, loop: 0, delaysMs },
      byteLength: body.length,
      digest: createHash('sha256').update(body).digest('hex'),
    };

    const { runtime, stagingDir, stagedBudget } = await cropper();
    try {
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
      // 55% of 24-frame lossless is well below 24-frame q100/q98 (so the sample skips Plan 0)
      // while the 12-frame 50ms lowest plan runs in full and fits.
      const tightCap = Math.floor(lossless.bytes.length * 0.55);
      const fitted = await runtime.runPromise(
        PictureCrop.use((port) =>
          port.crop({
            bytes: (async function* () {
              yield body;
            })(),
            facts: sourceFacts,
            region: fullSquare,
            size: 64,
            maxOutputBytes: tightCap,
          })
        )
      );
      if (fitted.kind !== 'cropped') throw new Error(`Expected cropped, got ${fitted.kind}`);
      expect(fitted.bytes.length).toBeLessThanOrEqual(tightCap);
      expect(fitted.facts.animation?.frames).toBe(12);
      expect(fitted.facts.animation?.delaysMs.reduce((a, b) => a + b, 0)).toBe(1000);
      expect(stagedBudget.usedBytes()).toBe(0);
      expect(await readdir(stagingDir)).toEqual([]);
    } finally {
      await runtime.dispose();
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
