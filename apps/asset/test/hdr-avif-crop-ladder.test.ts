import { describe, expect, it } from 'vitest';
import { decodedSequenceFramePath } from '../src/adapters/native/index.js';
import {
  animatedCropLadder,
  buildCropLadderAttempts,
  estimateFullSequenceBytes,
  parseIsobmffSampleSizes,
  planAnimatedAvifFrames,
  sampleCropPlan,
  sampleExceedsLimit,
} from '../src/adapters/sources/hdr-avif-crop-ladder.js';
import { drivenAdapterUnitTests } from './helpers/tags.js';

function box(
  type: string,
  payload: Buffer,
  options: { extended?: boolean; openEnded?: boolean } = {}
) {
  if (options.openEnded) {
    const header = Buffer.alloc(8);
    header.writeUInt32BE(0, 0);
    header.write(type, 4, 'ascii');
    return Buffer.concat([header, payload]);
  }
  if (options.extended) {
    const header = Buffer.alloc(16);
    header.writeUInt32BE(1, 0);
    header.write(type, 4, 'ascii');
    header.writeBigUInt64BE(BigInt(16 + payload.length), 8);
    return Buffer.concat([header, payload]);
  }
  const header = Buffer.alloc(8);
  header.writeUInt32BE(8 + payload.length, 0);
  header.write(type, 4, 'ascii');
  return Buffer.concat([header, payload]);
}

function stszBox(sizes: readonly number[], constantSize = 0) {
  const payload = Buffer.alloc(12 + (constantSize === 0 ? sizes.length * 4 : 0));
  payload.writeUInt32BE(0, 0);
  payload.writeUInt32BE(constantSize, 4);
  payload.writeUInt32BE(sizes.length, 8);
  if (constantSize === 0) {
    for (let index = 0; index < sizes.length; index++)
      payload.writeUInt32BE(sizes[index] ?? 0, 12 + index * 4);
  }
  return box('stsz', payload);
}

function trackBox(sizes: readonly number[], constantSize = 0) {
  return box('trak', box('mdia', box('minf', box('stbl', stszBox(sizes, constantSize)))));
}

describe('animated HDR crop ladder and frame planning', drivenAdapterUnitTests, () => {
  it('formats avifdec --index all frame paths with ten-digit zero-padded indices', () => {
    expect(decodedSequenceFramePath('/tmp/dir/decoded.png', 0)).toBe(
      '/tmp/dir/decoded-0000000000.png'
    );
    expect(decodedSequenceFramePath('/tmp/dir/decoded.png', 47)).toBe(
      '/tmp/dir/decoded-0000000047.png'
    );
    expect(decodedSequenceFramePath('/tmp/dir/decoded', 3)).toBe('/tmp/dir/decoded-0000000003');
  });

  it('merges only runs of frames shorter than the minimum interval while keeping exact ticks', () => {
    // 24 fps: 1 tick = 41.67 ms, so 40 ms leaves every frame untouched and 50 ms merges pairs.
    const fps24 = Array.from({ length: 6 }, () => 1);
    expect(planAnimatedAvifFrames(fps24, 24, 40)).toEqual(
      fps24.map((duration, index) => ({ index, duration }))
    );
    expect(planAnimatedAvifFrames(fps24, 24, 50)).toEqual([
      { index: 0, duration: 2 },
      { index: 2, duration: 2 },
      { index: 4, duration: 2 },
    ]);

    // 50 fps: 20 ms frames coalesce into 40 ms pairs and 60 ms triples.
    const fps50 = Array.from({ length: 6 }, () => 20);
    expect(planAnimatedAvifFrames(fps50, 1000, 40)).toEqual([
      { index: 0, duration: 40 },
      { index: 2, duration: 40 },
      { index: 4, duration: 40 },
    ]);
    expect(planAnimatedAvifFrames(fps50, 1000, 50)).toEqual([
      { index: 0, duration: 60 },
      { index: 3, duration: 60 },
    ]);

    // Long frames (>= 50 ms) and isolated short frames stay untouched; trailing short frames merge.
    expect(planAnimatedAvifFrames([100, 20, 20, 20, 100, 20, 100], 1000, 40)).toEqual([
      { index: 0, duration: 100 },
      { index: 1, duration: 60 },
      { index: 4, duration: 100 },
      { index: 5, duration: 20 },
      { index: 6, duration: 100 },
    ]);
    expect(planAnimatedAvifFrames([100, 100, 100, 100], 1000, 50)).toEqual([
      { index: 0, duration: 100 },
      { index: 1, duration: 100 },
      { index: 2, duration: 100 },
      { index: 3, duration: 100 },
    ]);

    // Short animation that would collapse to one frame keeps the last frame separate.
    expect(planAnimatedAvifFrames([15, 15, 15], 1000, 50)).toEqual([
      { index: 0, duration: 30 },
      { index: 2, duration: 15 },
    ]);

    // Invalid inputs return undefined.
    expect(planAnimatedAvifFrames([], 1000, 40)).toBeUndefined();
    expect(planAnimatedAvifFrames([100, 100], 0, 40)).toBeUndefined();
    expect(planAnimatedAvifFrames([100, 100], 1000, -1)).toBeUndefined();
    expect(planAnimatedAvifFrames([0, 100], 1000, 40)).toBeUndefined();
  });

  it('builds deduplicated ladder attempts from the single table and marks the lowest plan', () => {
    expect(animatedCropLadder).toEqual([
      { minimumIntervalMs: 0, quality: 100, alphaQuality: 100, speed: 8 },
      { minimumIntervalMs: 0, quality: 98, alphaQuality: 98, speed: 6 },
      { minimumIntervalMs: 40, quality: 100, alphaQuality: 100, speed: 8 },
      { minimumIntervalMs: 40, quality: 98, alphaQuality: 98, speed: 6 },
      { minimumIntervalMs: 50, quality: 100, alphaQuality: 100, speed: 8 },
      { minimumIntervalMs: 50, quality: 98, alphaQuality: 98, speed: 6 },
    ]);

    const fps50 = buildCropLadderAttempts({
      timescale: 1000,
      durations: Array.from({ length: 12 }, () => 20),
    });
    expect(fps50.map((a) => [a.plan.length, a.quality, a.speed, a.lowestPlan])).toEqual([
      [12, 100, 8, false],
      [12, 98, 6, false],
      [6, 100, 8, false],
      [6, 98, 6, false],
      [4, 100, 8, true],
      [4, 98, 6, true],
    ]);

    const fps24 = buildCropLadderAttempts({
      timescale: 24,
      durations: Array.from({ length: 12 }, () => 1),
    });
    expect(fps24.map((a) => [a.plan.length, a.quality, a.speed, a.lowestPlan])).toEqual([
      [12, 100, 8, false],
      [12, 98, 6, false],
      [6, 100, 8, true],
      [6, 98, 6, true],
    ]);

    const fps10 = buildCropLadderAttempts({
      timescale: 1000,
      durations: [100, 100, 100, 100],
    });
    expect(fps10.map((a) => [a.plan.length, a.quality, a.speed, a.lowestPlan])).toEqual([
      [4, 100, 8, true],
      [4, 98, 6, true],
    ]);

    // When frame count exceeds maxOutputFrames, only plans fitting maxOutputFrames remain.
    const limitedShort = buildCropLadderAttempts(
      { timescale: 1000, durations: [25, 25, 25, 25] },
      2
    );
    expect(limitedShort.map((a) => [a.plan.length, a.quality, a.lowestPlan])).toEqual([
      [2, 100, true],
      [2, 98, true],
    ]);
    expect(
      buildCropLadderAttempts({ timescale: 1000, durations: [100, 100, 100, 100] }, 2)
    ).toEqual([]);
    expect(buildCropLadderAttempts({ timescale: 1000, durations: [25, 25, 25, 25] }, 1)).toEqual(
      []
    );
  });

  it('picks evenly distributed multi-frame runs for sampling long plans', () => {
    const makePlan = (count: number) =>
      Array.from({ length: count }, (_, index) => ({ index, duration: 1 }));
    expect(sampleCropPlan(makePlan(15))).toBeUndefined();

    const sixteen = sampleCropPlan(makePlan(16));
    expect(sixteen?.runLength).toBe(3);
    expect(sixteen?.frames.map((frame) => frame.index)).toEqual([0, 1, 2, 5, 6, 7, 10, 11, 12]);

    const fortyEight = sampleCropPlan(makePlan(48));
    expect(fortyEight?.runLength).toBe(3);
    expect(fortyEight?.frames.map((frame) => frame.index)).toEqual([
      0, 1, 2, 12, 13, 14, 24, 25, 26, 36, 37, 38,
    ]);
  });

  it('estimates full sequence bytes from multi-track stsz boxes without inflating scene cuts', () => {
    // 4 runs of 3 frames (12 sampled frames) from a 96-frame panned photo:
    // keyframes/scene-cuts (0, 3, 6, 9) are 400 KB, consecutive inter frames are 4 KB.
    const color = [400000, 3000, 3000, 400000, 3000, 3000, 400000, 3000, 3000, 400000, 3000, 3000];
    const alpha = [50000, 1000, 1000, 50000, 1000, 1000, 50000, 1000, 1000, 50000, 1000, 1000];
    const ftyp = box('ftyp', Buffer.alloc(16));
    const moov = box('moov', Buffer.concat([trackBox(color), trackBox(alpha)]), { extended: true });
    const totalPayload = [...color, ...alpha].reduce((a, b) => a + b, 0);
    const mdat = box('mdat', Buffer.alloc(totalPayload), { openEnded: true });
    const avif = Buffer.concat([ftyp, moov, mdat]);

    expect(parseIsobmffSampleSizes(avif, 12)).toEqual(
      color.map((value, index) => value + (alpha[index] ?? 0))
    );
    const overhead = avif.length - totalPayload;
    const projected = estimateFullSequenceBytes(avif, 12, 3, 96);
    expect(projected).toBe(overhead + 450000 + 95 * 4000);
    expect(sampleExceedsLimit(projected, 5_242_880)).toBe(false);

    // Uneven sequence: first quarter noisy (200 KB/frame), other three quarters calm (4 KB/frame).
    const uneven = [
      200000, 200000, 200000, 200000, 4000, 4000, 200000, 4000, 4000, 200000, 4000, 4000,
    ];
    const unevenBuf = Buffer.concat([
      box('moov', trackBox(uneven)),
      box('mdat', Buffer.alloc(uneven.reduce((a, b) => a + b, 0))),
    ]);
    const unevenProjected = estimateFullSequenceBytes(unevenBuf, 12, 3, 48);
    // Average inter frame = (200000*2 + 4000*6)/8 = 53000 -> ~2.69 MB, well under 5 MiB.
    expect(unevenProjected).toBeGreaterThan(2_600_000);
    expect(unevenProjected).toBeLessThan(2_800_000);
    expect(sampleExceedsLimit(unevenProjected, 5_242_880)).toBe(false);

    // Constant-size stsz and skip threshold margin (requires > 1.25x limit).
    const constantBuf = box('moov', trackBox(Array(12).fill(0), 200_000));
    expect(parseIsobmffSampleSizes(constantBuf, 12)).toEqual(Array(12).fill(200_000));
    expect(sampleExceedsLimit(1_240_000, 1_000_000)).toBe(false);
    expect(sampleExceedsLimit(1_260_000, 1_000_000)).toBe(true);
    expect(sampleExceedsLimit(undefined, 1_000_000)).toBe(false);

    // Malformed or mismatched buffers return undefined so callers run the full encode.
    expect(parseIsobmffSampleSizes(Buffer.from([0, 0, 0, 4, 0, 0, 0, 0]), 12)).toBeUndefined();
    expect(
      parseIsobmffSampleSizes(Buffer.from([0, 0, 0, 1, 0x6d, 0x6f, 0x6f, 0x76]), 12)
    ).toBeUndefined();
    expect(parseIsobmffSampleSizes(constantBuf, 6)).toBeUndefined();
    expect(estimateFullSequenceBytes(Buffer.alloc(16), 12, 3, 48)).toBeUndefined();
  });
});
