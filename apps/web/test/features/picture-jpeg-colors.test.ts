import { Blob as NativeBlob } from 'node:buffer';
import { readFile } from 'node:fs/promises';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { openPicture } from '@/features/picture-editor/adapters/browser';
import { picturePolicy } from '../fixtures/picture-policy';
import { drivenAdapterUnitTests } from '../helpers/tags';

let jpeg: Buffer<ArrayBuffer>;
const decode = vi.fn(() => {
  throw new Error('Source reached the decoder.');
});
const worker = vi.fn(() => {
  throw new Error('Source reached the worker.');
});
beforeEach(async () => {
  vi.stubGlobal('Blob', NativeBlob);
  jpeg = await readFile(
    new URL('../fixtures/profile-jpeg-colors/profile-sdr.jpg', import.meta.url)
  );
  decode.mockClear();
  worker.mockClear();
  vi.stubGlobal('createImageBitmap', decode);
  vi.stubGlobal('Worker', worker);
  vi.stubGlobal('OffscreenCanvas', class {});
});
afterEach(() => vi.unstubAllGlobals());

it('rejects an incomplete JPEG before decoding', drivenAdapterUnitTests, async () => {
  expect(
    await openPicture(
      new Blob([jpeg.subarray(0, -2)], { type: 'image/jpeg' }),
      picturePolicy,
      undefined,
      new AbortController().signal
    )
  ).toMatchObject({ ok: false, error: 'Choose a valid JPEG picture.', retryable: true });
  expect(decode).not.toHaveBeenCalled();
  expect(worker).not.toHaveBeenCalled();
});

it(
  'honors cancellation during JPEG inspection before decoding',
  drivenAdapterUnitTests,
  async () => {
    const controller = new AbortController();
    class CancelledBlob extends Blob {
      slice(start = 0, end = this.size, type = '') {
        if (end - start === 65536) controller.abort();
        return super.slice(start, end, type);
      }
    }
    await expect(
      openPicture(
        new CancelledBlob([jpeg], { type: 'image/jpeg' }),
        picturePolicy,
        undefined,
        controller.signal
      )
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(decode).not.toHaveBeenCalled();
    expect(worker).not.toHaveBeenCalled();
  }
);
