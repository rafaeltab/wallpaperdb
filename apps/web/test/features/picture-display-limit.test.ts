import { readFile } from 'node:fs/promises';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { initialPictureCrop } from '@/features/picture-editor';
import { openPicture } from '@/features/picture-editor/adapters/browser';
import { picturePolicy } from '../fixtures/picture-policy';
import { drivenAdapterUnitTests } from '../helpers/tags';

/** A looping GIF of single-pixel frames, with one delay per frame in milliseconds. */
function animation(delays: number[]) {
  return new Blob(
    [
      Buffer.concat([
        Buffer.from('47494638396101000100800000000000ffffff', 'hex'),
        Buffer.from('21ff0b4e45545343415045322e300301000000', 'hex'),
        ...delays.map((delay) => {
          const centiseconds = (delay / 10).toString(16).padStart(2, '0');
          return Buffer.from(`21f90404${centiseconds}0000002c0000000001000100000202440100`, 'hex');
        }),
        Buffer.from('3b', 'hex'),
      ]),
    ],
    { type: 'image/gif' }
  );
}

async function frameDurations(picture: Blob) {
  const bytes = Buffer.from(await picture.arrayBuffer());
  const durations: number[] = [];
  for (let offset = 12; offset < bytes.length; ) {
    const size = bytes.readUInt32LE(offset + 4);
    if (bytes.toString('ascii', offset, offset + 4) === 'ANMF')
      durations.push(bytes.readUIntLE(offset + 8 + 12, 3));
    offset += 8 + size + (size % 2);
  }
  return durations;
}

describe('an animation with more frames than Asset can display', drivenAdapterUnitTests, () => {
  const qualities: number[] = [];

  beforeEach(async () => {
    qualities.length = 0;
    const encoded = new Blob(
      [await readFile(new URL('../fixtures/profile-canonical.webp', import.meta.url))],
      { type: 'image/webp' }
    );
    vi.stubGlobal('Worker', undefined);
    vi.stubGlobal('ImageData', class {});
    vi.stubGlobal('document', {
      createElement: () => ({
        width: 0,
        height: 0,
        getContext: () => ({ putImageData() {}, clearRect() {}, drawImage() {} }),
        toBlob(callback: (value: Blob) => void, _type: string, quality: number) {
          qualities.push(quality);
          callback(encoded);
        },
      }),
    });
  });
  afterEach(() => vi.unstubAllGlobals());

  async function process(delays: number[], maxFrames: number) {
    const signal = new AbortController().signal;
    const opened = await openPicture(
      animation(delays),
      picturePolicy,
      { maxPixels: 20000000, maxDecodedBytes: 536870912 },
      signal
    );
    if (!opened.ok || !('process' in opened.source)) throw new Error('Expected local source');
    const { source } = opened;
    try {
      const policy = { ...picturePolicy, animation: { available: true, maxFrames } };
      return await source.process(initialPictureCrop(source), policy, signal);
    } finally {
      source.dispose();
    }
  }

  it('lowers an excessive frame rate at full quality and keeps the duration', async () => {
    const picture = await process([20, 20, 20, 20, 20, 20], 3);
    expect(await frameDurations(picture)).toEqual([40, 40, 40]);
    expect(new Set(qualities)).toEqual(new Set([0.85]));
  });

  it('keeps an animation that is exactly at the limit', async () => {
    const picture = await process([20, 20, 20], 3);
    expect(await frameDurations(picture)).toEqual([20, 20, 20]);
  });

  it('refuses a slow animation instead of skipping frames people can see', async () => {
    await expect(process([100, 100, 100, 100], 3)).rejects.toThrow('has more than 3 frames');
    expect(qualities).toEqual([]);
  });
});
