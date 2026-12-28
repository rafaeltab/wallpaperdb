import { createHash } from 'node:crypto';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Layer, ManagedRuntime } from 'effect';
import { afterEach, describe, expect, it } from 'vitest';
import { nativeWorkLayer } from '../src/adapters/native/index.js';
import {
  estimateFullSequenceBytes,
  parseIsobmffSampleSizes,
  sampleCropPlan,
  sampleExceedsLimit,
} from '../src/adapters/sources/hdr-avif-crop-ladder.js';
import { createStagedByteBudget, pictureCropLayer } from '../src/adapters/sources/index.js';
import {
  PictureCrop,
  type PictureCropPixels,
  type SourceFacts,
} from '../src/capabilities/sources/index.js';
import type { Raster } from './fixtures/hdr-color.js';
import { encodeAnimatedAvif, hdrToolchainDir } from './fixtures/hdr-tools.js';
import { drivenAdapterIntegrationTests } from './helpers/tags.js';

const scratch: string[] = [];
afterEach(async () => {
  await Promise.all(scratch.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

const fullSquare = (size: number): PictureCropPixels => ({ left: 0, top: 0, size });

async function boundedCropper(maxStagedBytes = 268435456) {
  const stagingDir = await mkdtemp(join(tmpdir(), 'hdr-anim-crop-sampling-'));
  scratch.push(stagingDir);
  const stagedBudget = createStagedByteBudget(maxStagedBytes);
  const runtime = ManagedRuntime.make(
    pictureCropLayer({
      timeoutMs: 60000,
      stagedBudget,
      stagingDir,
      hdrToolchainDir,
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

const fps24DelaysMs = (count: number) =>
  Array.from(
    { length: count },
    (_, index) => Math.round(((index + 1) * 1000) / 24) - Math.round((index * 1000) / 24)
  );

const bytesStream = (body: Buffer) =>
  (async function* () {
    yield body;
  })();

describe('animated PQ crop sampling and staged budget', drivenAdapterIntegrationTests, () => {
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
    const sourceFacts: SourceFacts = {
      model: 'animated-hdr-pq-avif',
      mimeType: 'image/avif',
      width: 96,
      height: 96,
      hasAlpha: true,
      orientation: 1,
      animation: { frames: 24, loop: 0, delaysMs: fps24DelaysMs(24) },
      byteLength: body.length,
      digest: createHash('sha256').update(body).digest('hex'),
    };

    const { runtime, stagingDir, stagedBudget } = await boundedCropper();
    try {
      const lossless = await runtime.runPromise(
        PictureCrop.use((port) =>
          port.crop({
            bytes: bytesStream(body),
            facts: sourceFacts,
            pixels: fullSquare(96),
            size: 96,
            maxOutputBytes: 5242880,
            maxOutputFrames: 95,
          })
        )
      );
      if (lossless.kind !== 'cropped') throw new Error(lossless.kind);
      expect(lossless.facts.animation?.frames).toBe(24);
      const parsedSizes = parseIsobmffSampleSizes(lossless.bytes, 24);
      expect(parsedSizes).toHaveLength(24);
      expect(parsedSizes?.every((size) => size > 0)).toBe(true);

      const sampleSelection = sampleCropPlan(
        durations.map((duration, index) => ({ index, duration }))
      )!;
      const sampleBody = await encodeAnimatedAvif(
        sampleSelection.frames.map((frame) => frames[frame.index]!),
        {
          primaries: 9,
          transfer: 16,
          matrix: 0,
          bits: 10,
          alpha: true,
          timescale: 24,
          durations: sampleSelection.frames.map((frame) => frame.duration),
          repetitionCount: 'infinite',
        }
      );
      const tightCap = Math.ceil(lossless.bytes.length * 1.1);
      const estimated = estimateFullSequenceBytes(
        sampleBody,
        sampleSelection.frames.length,
        sampleSelection.runLength,
        24
      );
      expect(estimated).toBeDefined();
      expect(sampleExceedsLimit(estimated, tightCap)).toBe(false);

      const fitted = await runtime.runPromise(
        PictureCrop.use((port) =>
          port.crop({
            bytes: bytesStream(body),
            facts: sourceFacts,
            pixels: fullSquare(96),
            size: 96,
            maxOutputBytes: tightCap,
            maxOutputFrames: 95,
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

  it('skips over-budget higher plans via real avifenc sample estimates and runs long lowest plans in full', async () => {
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
    const sourceFacts: SourceFacts = {
      model: 'animated-hdr-pq-avif',
      mimeType: 'image/avif',
      width: 64,
      height: 64,
      hasAlpha: true,
      orientation: 1,
      animation: { frames: 24, loop: 0, delaysMs: fps24DelaysMs(24) },
      byteLength: body.length,
      digest: createHash('sha256').update(body).digest('hex'),
    };

    const { runtime, stagingDir, stagedBudget } = await boundedCropper();
    try {
      const lossless = await runtime.runPromise(
        PictureCrop.use((port) =>
          port.crop({
            bytes: bytesStream(body),
            facts: sourceFacts,
            pixels: fullSquare(64),
            size: 64,
            maxOutputBytes: 5242880,
            maxOutputFrames: 95,
          })
        )
      );
      if (lossless.kind !== 'cropped') throw new Error(lossless.kind);
      const tightCap = Math.floor(lossless.bytes.length * 0.55);

      const sampleSelection = sampleCropPlan(
        durations.map((duration, index) => ({ index, duration }))
      )!;
      const sampleBody = await encodeAnimatedAvif(
        sampleSelection.frames.map((frame) => frames[frame.index]!),
        {
          primaries: 9,
          transfer: 16,
          matrix: 0,
          bits: 10,
          alpha: true,
          timescale: 24,
          durations: sampleSelection.frames.map((frame) => frame.duration),
          repetitionCount: 'infinite',
        }
      );
      const estimated = estimateFullSequenceBytes(
        sampleBody,
        sampleSelection.frames.length,
        sampleSelection.runLength,
        24
      );
      expect(sampleExceedsLimit(estimated, tightCap)).toBe(true);

      const fitted = await runtime.runPromise(
        PictureCrop.use((port) =>
          port.crop({
            bytes: bytesStream(body),
            facts: sourceFacts,
            pixels: fullSquare(64),
            size: 64,
            maxOutputBytes: tightCap,
            maxOutputFrames: 95,
          })
        )
      );
      if (fitted.kind !== 'cropped') throw new Error(`Expected cropped, got ${fitted.kind}`);
      expect(fitted.bytes.length).toBeLessThanOrEqual(tightCap);
      expect(fitted.facts.animation?.frames).toBe(12);
      expect(fitted.facts.animation?.delaysMs.reduce((a, b) => a + b, 0)).toBe(1000);

      const slowFrames = frames.slice(0, 16);
      const slowDurations = Array.from({ length: 16 }, () => 100);
      const slowBody = await encodeAnimatedAvif(slowFrames, {
        primaries: 9,
        transfer: 16,
        matrix: 0,
        bits: 10,
        alpha: true,
        timescale: 1000,
        durations: slowDurations,
        repetitionCount: 'infinite',
      });
      const slowFacts: SourceFacts = {
        model: 'animated-hdr-pq-avif',
        mimeType: 'image/avif',
        width: 64,
        height: 64,
        hasAlpha: true,
        orientation: 1,
        animation: { frames: 16, loop: 0, delaysMs: slowDurations },
        byteLength: slowBody.length,
        digest: createHash('sha256').update(slowBody).digest('hex'),
      };
      const slowLossless = await runtime.runPromise(
        PictureCrop.use((port) =>
          port.crop({
            bytes: bytesStream(slowBody),
            facts: slowFacts,
            pixels: fullSquare(64),
            size: 64,
            maxOutputBytes: 5242880,
            maxOutputFrames: 95,
          })
        )
      );
      if (slowLossless.kind !== 'cropped') throw new Error(slowLossless.kind);
      const slowQ98Cap = Math.floor(slowLossless.bytes.length * 0.9);
      const slowFitted = await runtime.runPromise(
        PictureCrop.use((port) =>
          port.crop({
            bytes: bytesStream(slowBody),
            facts: slowFacts,
            pixels: fullSquare(64),
            size: 64,
            maxOutputBytes: slowQ98Cap,
            maxOutputFrames: 95,
          })
        )
      );
      if (slowFitted.kind !== 'cropped')
        throw new Error(`Expected cropped, got ${slowFitted.kind}`);
      expect(slowFitted.bytes.length).toBeLessThanOrEqual(slowQ98Cap);
      expect(slowFitted.facts.animation?.frames).toBe(16);

      expect(stagedBudget.usedBytes()).toBe(0);
      expect(await readdir(stagingDir)).toEqual([]);
    } finally {
      await runtime.dispose();
    }
  });

  it('bounds both decode-once and filtered-frame staging without leaking budget or scratch files', async () => {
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
    const job = (size: number) => ({
      bytes: bytesStream(body),
      facts: sourceFacts,
      pixels: fullSquare(64),
      size,
      maxOutputBytes: 1048576,
      maxOutputFrames: 95,
    });

    const decodeTight = await boundedCropper(body.length + 1_300_000);
    const filterTight = await boundedCropper(body.length + 4_500_000);
    try {
      const decodeFail = await decodeTight.runtime.runPromise(
        PictureCrop.use((port) => port.crop(job(64)))
      );
      expect(decodeFail).toEqual({ kind: 'processing-limit-exceeded' });
      expect(decodeTight.stagedBudget.usedBytes()).toBe(0);
      expect(await readdir(decodeTight.stagingDir)).toEqual([]);

      const filterFail = await filterTight.runtime.runPromise(
        PictureCrop.use((port) => port.crop(job(512)))
      );
      expect(filterFail).toEqual({ kind: 'processing-limit-exceeded' });
      expect(filterTight.stagedBudget.usedBytes()).toBe(0);
      expect(await readdir(filterTight.stagingDir)).toEqual([]);
    } finally {
      await decodeTight.runtime.dispose();
      await filterTight.runtime.dispose();
    }
  });
});
