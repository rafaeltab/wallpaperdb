import { Blob as NativeBlob } from 'node:buffer';
import { readFile } from 'node:fs/promises';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { openPictureSource } from '@/features/picture-editor/adapters/browser';
import { app, xmp } from '../fixtures/picture-containers';
import { drivenAdapterUnitTests } from '../helpers/tags';

const declaration = xmp('xmlns:hdrgm="http://ns.adobe.com/hdr-gain-map/1.0/" hdrgm:Version="1.0">');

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

it('inspects declarations following entropy-coded scan data', drivenAdapterUnitTests, async () => {
  const bytes = Buffer.concat([jpeg.subarray(0, -2), declaration, jpeg.subarray(-2)]);
  await expect(openPictureSource(new Blob([bytes]), new AbortController().signal)).rejects.toThrow(
    'Unable to tell whether this picture is HDR'
  );
  expect(decode).not.toHaveBeenCalled();
});

it(
  'preserves SDR admission when XMP describes a gain-map namespace without declaring it',
  drivenAdapterUnitTests,
  async () => {
    const payload =
      'http://ns.adobe.com/xap/1.0/\0<x:xmpmeta xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:description>http://ns.adobe.com/hdr-gain-map/1.0/</dc:description></x:xmpmeta>';
    const bytes = Buffer.concat([jpeg.subarray(0, 2), app(225, payload), jpeg.subarray(2)]);
    vi.stubGlobal(
      'Worker',
      class {
        onmessage: ((event: MessageEvent) => void) | null = null;
        postMessage() {
          queueMicrotask(() =>
            this.onmessage?.(
              new MessageEvent('message', {
                data: { ok: true, blob: new Blob(['preview']), width: 800, height: 400 },
              })
            )
          );
        }
        terminate() {}
      }
    );
    const source = await openPictureSource(new Blob([bytes]), new AbortController().signal);
    expect(source).toMatchObject({ width: 800, height: 400 });
    source.dispose();
  }
);

it(
  'finds declarations across large APP segments without reading the complete source',
  drivenAdapterUnitTests,
  async () => {
    const payload = Buffer.concat([
      Buffer.from('http://ns.adobe.com/xap/1.0/\0'),
      Buffer.alloc(64000, 32),
      Buffer.from('<x:xmpmeta xmlns:g="http://ns.adobe.com/hdr-gain-map/1.0/"/>'),
    ]);
    const bytes = Buffer.concat([
      jpeg.subarray(0, 2),
      app(224, Buffer.alloc(60000)),
      app(225, payload),
      jpeg.subarray(2),
    ]);
    const reads: number[] = [];
    class TrackedBlob extends Blob {
      slice(start = 0, end = this.size, type = '') {
        reads.push(end - start);
        return super.slice(start, end, type);
      }
    }
    await expect(
      openPictureSource(new TrackedBlob([bytes]), new AbortController().signal)
    ).rejects.toThrow('Unable to tell whether this picture is HDR');
    expect(Math.max(...reads)).toBeLessThanOrEqual(65536);
    expect(decode).not.toHaveBeenCalled();
  }
);

it(
  'honors cancellation during JPEG color inspection before decoding',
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
      openPictureSource(new CancelledBlob([jpeg]), controller.signal)
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(decode).not.toHaveBeenCalled();
    expect(worker).not.toHaveBeenCalled();
  }
);
