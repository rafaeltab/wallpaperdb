import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { initialPictureCrop } from '../index';
import { openPicture } from './browser';
import { gifPictureJob } from './gif';
import { picturePolicy } from '../../../../test/fixtures/picture-policy';
import { drivenAdapterUnitTests } from '../../../../test/helpers/tags';

/** A looping GIF of single-pixel frames that each last 100 ms. */
function animation(frames: number) {
  const frame = Buffer.from('21f904040a0000002c0000000001000100000202440100', 'hex');
  return new Blob(
    [
      Buffer.concat([
        Buffer.from('47494638396101000100800000000000ffffff', 'hex'),
        Buffer.from('21ff0b4e45545343415045322e300301000000', 'hex'),
        ...Array<Buffer>(frames).fill(frame),
        Buffer.from('3b', 'hex'),
      ]),
    ],
    { type: 'image/gif' }
  );
}

/** A WebP container of 20 bytes around the image payload. */
function encodedFrame(payloadBytes: number) {
  const bytes = Buffer.alloc(20 + payloadBytes);
  bytes.write('RIFF', 0, 'ascii');
  bytes.writeUInt32LE(bytes.length - 8, 4);
  bytes.write('WEBPVP8 ', 8, 'ascii');
  bytes.writeUInt32LE(payloadBytes, 16);
  return new Blob([bytes], { type: 'image/webp' });
}

describe('fitting an animation within the output byte limit', drivenAdapterUnitTests, () => {
  const encode = vi.fn<(quality: number) => Blob>();

  beforeEach(() => {
    encode.mockReset();
    vi.stubGlobal('Worker', undefined);
    vi.stubGlobal('ImageData', class {});
    vi.stubGlobal('document', {
      createElement: () => ({
        width: 0,
        height: 0,
        getContext: () => ({ putImageData() {}, clearRect() {}, drawImage() {} }),
        toBlob: (callback: (value: Blob) => void, _type: string, quality: number) =>
          callback(encode(quality)),
      }),
    });
  });
  afterEach(() => vi.unstubAllGlobals());

  async function process(
    frames: number,
    policy: Partial<typeof picturePolicy>,
    { maxDecodedBytes = 536870912, controller = new AbortController() } = {}
  ) {
    const opened = await openPicture(
      animation(frames),
      picturePolicy,
      { maxPixels: 20000000, maxDecodedBytes },
      controller.signal
    );
    if (!opened.ok || !('process' in opened.source)) throw new Error('Expected local source');
    const { source } = opened;
    try {
      return await source.process(
        initialPictureCrop(source),
        { ...picturePolicy, ...policy },
        controller.signal
      );
    } finally {
      source.dispose();
    }
  }

  it('accepts an animation of exactly the byte limit and rejects one byte more', async () => {
    encode.mockImplementation(() => encodedFrame(100));
    // 44 bytes of file headers, and 24 + 8 + 100 bytes for each frame.
    const fitted = await process(3, { maxOutputBytes: 440 });
    expect(fitted.size).toBe(440);
    expect(encode.mock.calls).toEqual([[0.85], [0.85], [0.85]]);

    await expect(process(3, { maxOutputBytes: 439 })).rejects.toThrow(
      'animation cannot fit the 439 byte limit'
    );
  });

  it('refuses too many frames even after the byte limit stops the encoding', async () => {
    encode.mockImplementation(() => encodedFrame(100));
    const job = gifPictureJob(
      {
        action: 'process',
        file: animation(4),
        crop: initialPictureCrop({ width: 1, height: 1 }),
        policy: {
          ...picturePolicy,
          maxOutputBytes: 1,
          animation: { available: true, maxFrames: 3 },
        },
        limits: { maxPixels: 20000000, maxDecodedBytes: 536870912 },
      },
      new AbortController().signal,
      false
    );
    await expect(job).rejects.toThrow('has more than 3 frames');
    expect(encode).toHaveBeenCalledTimes(2);
  });

  it('tries a lower quality when the best one would also exceed the decoded limit', async () => {
    encode.mockImplementation((quality) => encodedFrame(quality === 0.85 ? 580 : 100));
    const fitted = await process(
      4,
      { output: { ...picturePolicy.output, width: 1, height: 1 }, maxOutputBytes: 1000 },
      { maxDecodedBytes: 2000 }
    );
    expect(fitted.size).toBe(572);
    expect(encode.mock.calls).toEqual([[0.85], [0.85], [0.65], [0.65], [0.65], [0.65]]);
  });

  it('can be cancelled while it only reads the remaining frames', async () => {
    const controller = new AbortController();
    encode.mockImplementation(() => {
      const frame = encodedFrame(100);
      if (encode.mock.calls.length < 2) return frame;
      const bytes = frame.arrayBuffer();
      return Object.assign(frame, {
        arrayBuffer() {
          controller.abort();
          return bytes;
        },
      });
    });
    await expect(process(5, { maxOutputBytes: 1 }, { controller })).rejects.toMatchObject({
      name: 'AbortError',
    });
    expect(encode).toHaveBeenCalledTimes(2);
  });
});
