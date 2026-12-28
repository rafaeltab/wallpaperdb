import { createHash } from 'node:crypto';
import { Layer, ManagedRuntime } from 'effect';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { nativeWorkLayer } from '../src/adapters/native/index.js';
import { createStagedByteBudget, pictureCropLayer } from '../src/adapters/sources/index.js';
import { PictureCrop, RenditionProcessor } from '../src/capabilities/sources/index.js';
import { encodeTransfer, hdrChart, mapColor } from './fixtures/hdr-color.js';
import {
  type Chart,
  createRuntime,
  drain,
  hdrScratchDir,
  job,
  removeHdrScratch,
} from './fixtures/hdr-processing.js';
import { decodeAnimatedAvif, encodeAnimatedAvif, hdrToolchainDir } from './fixtures/hdr-tools.js';
import { drivenAdapterIntegrationTests } from './helpers/tags.js';

afterEach(removeHdrScratch);

const pq10: Chart = { transfer: 'pq', gamut: 'rec2020', bits: 10, alpha: true };
const animation = { frames: 2, loop: 0, delaysMs: [300, 700] };
const lightLevels = 'CLLI           : 1000, 400';

describe('light levels of an animated PQ AVIF', drivenAdapterIntegrationTests, () => {
  let source: Buffer;
  beforeAll(async () => {
    const signal = mapColor(hdrChart(true), (rgb) => encodeTransfer('pq', 'rec2020', rgb));
    source = await encodeAnimatedAvif([signal, signal], {
      primaries: 9,
      transfer: 16,
      matrix: 0,
      bits: 10,
      alpha: true,
      clli: [1000, 400],
      timescale: 1000,
      durations: animation.delaysMs,
      repetitionCount: 'infinite',
    });
    expect((await decodeAnimatedAvif(source)).info).toContain(lightLevels);
  });

  it('survive a picture crop', async () => {
    const runtime = ManagedRuntime.make(
      pictureCropLayer({
        timeoutMs: 60000,
        stagedBudget: createStagedByteBudget(268435456),
        stagingDir: await hdrScratchDir('hdr-light-levels-'),
        hdrToolchainDir,
      }).pipe(Layer.provide(nativeWorkLayer()))
    );
    try {
      const result = await runtime.runPromise(
        PictureCrop.use((port) =>
          port.crop({
            bytes: (async function* () {
              yield source;
            })(),
            facts: {
              model: 'animated-hdr-pq-avif',
              mimeType: 'image/avif',
              width: 96,
              height: 64,
              hasAlpha: true,
              orientation: 1,
              animation,
              byteLength: source.length,
              digest: createHash('sha256').update(source).digest('hex'),
            },
            pixels: { left: 24, top: 8, size: 48 },
            size: 64,
            maxOutputBytes: 5242880,
            maxOutputFrames: 95,
          })
        )
      );
      if (result.kind !== 'cropped') throw new Error(`Expected cropped, got ${result.kind}`);
      const saved = await decodeAnimatedAvif(result.bytes);
      expect(saved.info).toContain(lightLevels);
      expect(saved.frames).toHaveLength(2);
    } finally {
      await runtime.dispose();
    }
  });

  it('survive animated HDR delivery', async () => {
    const { runtime } = await createRuntime();
    try {
      const result = await runtime.runPromise(
        RenditionProcessor.use((processor) =>
          processor.process({
            ...job(
              'light-levels',
              source,
              pq10,
              { width: 40, height: 40, framing: 'cover' },
              { model: 'animated-hdr-pq-avif', animation }
            ),
            motion: 'animated',
          })
        )
      );
      if (result.kind !== 'processed') throw new Error(`Expected processed, got ${result.kind}`);
      const delivered = await decodeAnimatedAvif(await drain(result.bytes));
      await runtime.runPromise(result.close());
      expect(delivered.info).toContain(lightLevels);
      expect(delivered.frames).toHaveLength(2);
    } finally {
      await runtime.dispose();
    }
  });
});
