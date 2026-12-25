import { readdir, readFile } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';
import {
  hdrPictureCropAnimationLimits,
  Sources,
  TemporaryPictures,
} from '../src/capabilities/sources/index.js';
import {
  compareAppearance,
  cropSquare,
  encodeTransfer,
  hdrChart,
  mapColor,
  type Raster,
  resample,
} from './fixtures/hdr-color.js';
import { type Chart, hdrScratchDir } from './fixtures/hdr-processing.js';
import { decodeAnimatedAvif, encodeAnimatedAvif } from './fixtures/hdr-tools.js';
import { serviceCompositionTests } from './helpers/tags.js';
import {
  accept,
  acceptedBytes,
  createPicture,
  crop,
  expectReclaimed,
  first,
  leftSquare,
  owner,
  picture,
  sendOriginal,
  service,
  thresholds,
  toLight,
  useTemporaryPictureServices,
} from './helpers/temporary-picture-service.js';

useTemporaryPictureServices();

const animatedPq: Chart = { transfer: 'pq', gamut: 'rec2020', bits: 10, alpha: true };

/** A partially transparent chart whose rows move by a different distance in every frame. */
const movingChart = (frames: number, light = hdrChart(true)) =>
  Array.from({ length: frames }, (_, frame): Raster => {
    const { width, height, data } = light;
    const moved = new Float64Array(data.length);
    for (let y = 0; y < height; y++)
      for (let x = 0; x < width; x++)
        for (let channel = 0; channel < 4; channel++)
          moved[(y * width + x) * 4 + channel] =
            data[(y * width + ((x + frame * 7) % width)) * 4 + channel] ?? 0;
    return { width, height, data: moved };
  });

const animate = (
  signals: readonly Raster[],
  durations: readonly number[],
  extra: { readonly transfer?: number; readonly repetitionCount?: 'infinite' | number } = {}
) =>
  encodeAnimatedAvif(signals, {
    primaries: 9,
    transfer: extra.transfer ?? 16,
    matrix: 0,
    bits: 10,
    alpha: true,
    privateMetadata: true,
    timescale: 1000,
    durations,
    repetitionCount: extra.repetitionCount ?? 2,
  });
const pqSignals = (lights: readonly Raster[]) =>
  lights.map((light) => mapColor(light, (rgb) => encodeTransfer('pq', 'rec2020', rgb)));

/** Fitting 5 MiB may cost quality, so a reduced crop is held to the `avif-8` class of
 * hdr-avif-processor.test.ts instead of the 10-bit one. */
const reducedThresholds = {
  deltaEMean: 1.5,
  deltaEP95: 3,
  deltaEMax: 8,
  luminanceRelativeP95: 0.08,
  luminanceFloorNits: 0.1,
};

/** A 512 x 512 signal with film grain and a horizontal transparency ramp. */
function grain(seed: number, strength = 0.05): Raster {
  const size = 512;
  const data = new Float64Array(size * size * 4);
  let state = seed + 1;
  for (let at = 0; at < data.length; at += 4) {
    const x = (at / 4) % size;
    for (let channel = 0; channel < 3; channel++) {
      state = (state * 1664525 + 1013904223) >>> 0;
      data[at + channel] =
        0.35 + 0.15 * Math.sin((x + seed * 9) / 40) + strength * (state / 2 ** 32);
    }
    data[at + 3] = x / size;
  }
  return { width: size, height: size, data };
}

/** Verifies every saved frame against its matching original frame at the `avif-8` fidelity class. */
async function expectReducedFrames(
  originalBytes: Buffer,
  savedBytes: Buffer,
  expectedIndices: readonly number[]
) {
  const originals = (await decodeAnimatedAvif(originalBytes)).frames;
  const saved = await decodeAnimatedAvif(savedBytes);
  expect(saved.info).toContain('Color Primaries: 9');
  expect(saved.info).toContain('Bit Depth      : 10');
  expect(saved.frames).toHaveLength(expectedIndices.length);
  for (const [position, sourceIndex] of expectedIndices.entries()) {
    const [original, frame] = [originals[sourceIndex], saved.frames[position]];
    if (!original || !frame) throw new Error('Expected every frame');
    const appearance = compareAppearance(
      toLight(original, animatedPq),
      toLight(frame, animatedPq),
      'rec2020',
      reducedThresholds
    );
    expect(appearance.failures).toEqual([]);
    expect(appearance.maxAlphaError).toBeLessThanOrEqual(2 / 255);
  }
}

/** The processes whose command names a path, which every native tool of a crop does. */
async function processesUsing(path: string) {
  const commands = await Promise.all(
    (await readdir('/proc'))
      .filter((entry) => /^\d+$/.test(entry))
      .map((pid) => readFile(`/proc/${pid}/cmdline`, 'utf8').catch(() => ''))
  );
  return commands.filter((command) => command.includes(path));
}

describe('animated temporary pictures in the composed service', serviceCompositionTests, () => {
  it('accepts the same crop of every frame, still HDR with its transparency and timing', async () => {
    const asset = service();
    try {
      const body = await animate(pqSignals(movingChart(3)), [120, 40, 500]);
      const frames = (await decodeAnimatedAvif(body)).frames;
      const assetId = await createPicture(asset);
      const candidateId = await sendOriginal(asset, assetId, body);
      const region = { x: 24 / 96, y: 8 / 64, width: 48 / 96, height: 48 / 64 };
      expect(await crop(asset, assetId, candidateId, region)).toMatchObject({
        candidate: { status: 'ready' },
      });
      await accept(asset, assetId, candidateId);
      const { facts, bytes } = await acceptedBytes(asset, assetId);
      expect(facts).toMatchObject({
        model: 'animated-hdr-pq-avif',
        width: 512,
        height: 512,
        hasAlpha: true,
        // Two repetitions play it three times.
        animation: { frames: 3, loop: 3, delaysMs: [120, 40, 500] },
      });
      expect(bytes.includes('HDR-FIXTURE-PRIVATE')).toBe(false);
      const saved = await decodeAnimatedAvif(bytes);
      expect(saved.frames).toHaveLength(3);
      for (const [index, frame] of saved.frames.entries()) {
        const original = frames[index];
        if (!original) throw new Error('Expected as many original frames');
        const reference = resample(cropSquare(toLight(original, animatedPq), 24, 8, 48), 512, 512);
        const appearance = compareAppearance(
          reference,
          toLight(frame, animatedPq),
          'rec2020',
          thresholds
        );
        expect(appearance.failures).toEqual([]);
        expect(appearance.maxAlphaError).toBeLessThanOrEqual(2 / 1023);
      }
      await asset.reclaim();
      await expectReclaimed(candidateId);
    } finally {
      await asset.dispose();
    }
  });

  it('reduces a crop above 5 MiB at quality 98 without changing its timing or loop count', {
    timeout: 120000,
  }, async () => {
    const asset = service();
    try {
      const delaysMs = [50, 80, 50, 120, 50, 80, 50, 200, 50, 80, 50, 400];
      const body = await animate(
        delaysMs.map((_, seed) => grain(seed, 0.02)),
        delaysMs
      );
      expect(body.length).toBeGreaterThan(5242880);
      const assetId = await createPicture(asset);
      const candidateId = await sendOriginal(asset, assetId, body);
      expect(
        await crop(asset, assetId, candidateId, { x: 0, y: 0, width: 1, height: 1 })
      ).toMatchObject({ candidate: { status: 'ready' } });
      await accept(asset, assetId, candidateId);
      const { facts, bytes } = await acceptedBytes(asset, assetId);
      expect(bytes.length).toBeLessThanOrEqual(5242880);
      expect(facts).toMatchObject({
        model: 'animated-hdr-pq-avif',
        hasAlpha: true,
        animation: { frames: delaysMs.length, loop: 3, delaysMs },
      });
      await expectReducedFrames(
        body,
        bytes,
        delaysMs.map((_, index) => index)
      );
    } finally {
      await asset.dispose();
    }
  });

  it('merges short frames to fit 5 MiB while keeping total duration and loop count', {
    timeout: 120000,
  }, async () => {
    const asset = service();
    try {
      const delaysMs = Array.from({ length: 14 }, () => 20);
      const body = await animate(
        delaysMs.map((_, seed) => grain(seed, 0.05)),
        delaysMs
      );
      expect(body.length).toBeGreaterThan(5242880);
      const assetId = await createPicture(asset);
      const candidateId = await sendOriginal(asset, assetId, body);
      expect(
        await crop(asset, assetId, candidateId, { x: 0, y: 0, width: 1, height: 1 })
      ).toMatchObject({ candidate: { status: 'ready' } });
      await accept(asset, assetId, candidateId);
      const { facts, bytes } = await acceptedBytes(asset, assetId);
      expect(bytes.length).toBeLessThanOrEqual(5242880);
      expect(facts).toMatchObject({
        model: 'animated-hdr-pq-avif',
        hasAlpha: true,
        animation: { frames: 7, loop: 3, delaysMs: Array.from({ length: 7 }, () => 40) },
      });
      await expectReducedFrames(body, bytes, [0, 2, 4, 6, 8, 10, 12]);
    } finally {
      await asset.dispose();
    }
  });

  it('refuses an animation that cannot fit 5 MiB and keeps the saved picture', {
    timeout: 120000,
  }, async () => {
    const asset = service();
    try {
      const assetId = await createPicture(asset);
      const existing = await animate(pqSignals(movingChart(2)), [120, 120]);
      const firstCandidate = await sendOriginal(asset, assetId, existing);
      expect(await crop(asset, assetId, firstCandidate, leftSquare)).toMatchObject({
        candidate: { status: 'ready' },
      });
      await accept(asset, assetId, firstCandidate);
      const before = (await acceptedBytes(asset, assetId)).facts.digest;

      const delaysMs = [40, 80, 40, 120, 40, 80, 40, 200, 40, 80, 40, 400];
      const oversized = await animate(
        delaysMs.map((_, seed) => grain(seed, 0.05)),
        delaysMs
      );
      expect(oversized.length).toBeGreaterThan(5242880);
      const nextCandidate = await sendOriginal(asset, assetId, oversized, {
        operation: 'replace-set',
        expectedSourceSetRevision: '1',
      });
      expect(
        await crop(asset, assetId, nextCandidate, { x: 0, y: 0, width: 1, height: 1 })
      ).toMatchObject({ candidate: { status: 'rejected', reason: 'encoded-size-limit' } });
      expect((await acceptedBytes(asset, assetId)).facts.digest).toBe(before);
    } finally {
      await asset.dispose();
    }
  });

  it('stops a crop, its tools and its scratch when the Owner cancels, and reclaims the picture', async () => {
    const stagingDir = await hdrScratchDir('hdr-cancelled-crop-');
    const asset = service(picture, stagingDir);
    try {
      const body = await animate(
        pqSignals(movingChart(60)),
        Array.from({ length: 60 }, () => 40)
      );
      const assetId = await createPicture(asset);
      const candidateId = await sendOriginal(asset, assetId, body);
      const request = new AbortController();
      const cropping = asset.runtime.runPromise(
        TemporaryPictures.use((pictures) => pictures.crop(owner, assetId, candidateId, leftSquare)),
        { signal: request.signal }
      );
      const outcome = cropping.then(
        () => 'finished',
        () => 'interrupted'
      );
      await expect.poll(() => processesUsing(stagingDir), { timeout: 10000 }).not.toEqual([]);
      request.abort();
      expect(await outcome).toBe('interrupted');
      await expect.poll(() => processesUsing(stagingDir), { timeout: 2000 }).toEqual([]);
      await expect.poll(() => readdir(stagingDir), { timeout: 2000 }).toEqual([]);
      await asset.runtime.runPromise(Sources.use((s) => s.cancel(owner, assetId, candidateId)));
      await asset.reclaim();
      await expectReclaimed(candidateId);
    } finally {
      await asset.dispose();
    }
  });

  it('accepts a 95-frame 512x512 (24.9 MP) animated PQ crop at the measured limit within 60 s', {
    timeout: 120000,
  }, async () => {
    const asset = service();
    try {
      const frames = hdrPictureCropAnimationLimits.maxAnimationFrames;
      const flat: Raster = {
        width: 512,
        height: 512,
        data: new Float64Array(512 * 512 * 4).fill(0.5),
      };
      const delaysMs = Array.from({ length: frames }, () => 40);
      const body = await animate(
        Array.from({ length: frames }, () => flat),
        delaysMs
      );
      const assetId = await createPicture(asset);
      const candidateId = await sendOriginal(asset, assetId, body);
      expect(
        await crop(asset, assetId, candidateId, { x: 0, y: 0, width: 1, height: 1 })
      ).toMatchObject({ candidate: { status: 'ready' } });
      await accept(asset, assetId, candidateId);
      const { facts } = await acceptedBytes(asset, assetId);
      expect(facts).toMatchObject({
        model: 'animated-hdr-pq-avif',
        width: 512,
        height: 512,
        animation: { frames, loop: 3, delaysMs },
      });
    } finally {
      await asset.dispose();
    }
  });

  it.each([
    {
      name: 'animated HLG',
      body: () => animate(movingChart(2), [100, 100], { transfer: 18 }),
      reason: 'unsupported-source-model',
    },
    {
      name: 'more animated pixels than the HDR crop limit (96 x 512^2)',
      body: () => {
        const frames =
          Math.floor(hdrPictureCropAnimationLimits.maxAnimationPixels / (512 * 512)) + 1;
        const flat: Raster = {
          width: 512,
          height: 512,
          data: new Float64Array(512 * 512 * 4).fill(0.5),
        };
        return animate(
          Array.from({ length: frames }, () => flat),
          Array.from({ length: frames }, () => 40)
        );
      },
      reason: 'geometry-limit',
    },
    {
      name: 'more frames than the HDR crop limit even at small dimensions (96 x 128^2)',
      body: () => {
        const frames = hdrPictureCropAnimationLimits.maxAnimationFrames + 1;
        const flat: Raster = {
          width: 128,
          height: 128,
          data: new Float64Array(128 * 128 * 4).fill(0.5),
        };
        return animate(
          Array.from({ length: frames }, () => flat),
          Array.from({ length: frames }, () => 40)
        );
      },
      reason: 'geometry-limit',
    },
  ])('refuses $name before any crop', { timeout: 120000 }, async ({ body, reason }) => {
    const asset = service();
    try {
      const assetId = await createPicture(asset);
      const proposed = await asset.runtime.runPromise(
        Sources.use((s) => s.create(owner, assetId, { ...first, idempotencyKey: 'refused' }))
      );
      if (proposed.kind !== 'candidate') throw new Error('Expected a candidate');
      const { candidateId } = proposed.candidate;
      const content = await body();
      const bytes = Object.assign(
        (async function* () {
          yield content;
        })(),
        { cancel: () => {} }
      );
      expect(
        await asset.runtime.runPromise(
          TemporaryPictures.use((p) => p.upload(owner, assetId, candidateId, bytes))
        )
      ).toMatchObject({ candidate: { status: 'rejected', reason } });
    } finally {
      await asset.dispose();
    }
  });
});
