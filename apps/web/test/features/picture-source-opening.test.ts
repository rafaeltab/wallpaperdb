import { Blob as NativeBlob } from 'node:buffer';
import { readFile } from 'node:fs/promises';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PictureSelectionPolicy } from '@/features/picture-editor';
import { openPicture } from '@/features/picture-editor/adapters/browser';
import { avif, box, CountedBlob, fixture, nclx, pngChunk } from '../fixtures/picture-containers';
import { picturePolicy } from '../fixtures/picture-policy';
import { drivenAdapterUnitTests } from '../helpers/tags';

const limits = { maxPixels: 20_000_000, maxDecodedBytes: 80_000_000 };
const allHdrPolicy: PictureSelectionPolicy = {
  ...picturePolicy,
  temporaryInput: {
    ...picturePolicy.temporaryInput,
    models: [
      'pq-avif',
      'hlg-avif',
      'animated-pq-avif',
      'android-gain-map-jpeg',
      'old-apple-gain-map-jpeg',
      'new-apple-gain-map-jpeg',
    ],
  },
};

function stubPreviewWorker(width = 512, height = 512) {
  const preview = new Blob(['preview'], { type: 'image/png' });
  const worker = vi.fn(
    class {
      onmessage: ((event: MessageEvent) => void) | null = null;
      terminate() {}
      postMessage() {
        queueMicrotask(() =>
          this.onmessage?.(
            new MessageEvent('message', { data: { ok: true, blob: preview, width, height } })
          )
        );
      }
    }
  );
  vi.stubGlobal('OffscreenCanvas', class {});
  vi.stubGlobal('Worker', worker);
  return { preview, worker };
}

function forbidDecoding() {
  const decode = vi.fn(() => {
    throw new Error('Source reached the decoder.');
  });
  const worker = vi.fn(
    class {
      constructor() {
        throw new Error('Source reached the worker.');
      }
    }
  );
  vi.stubGlobal('createImageBitmap', decode);
  vi.stubGlobal('Worker', worker);
  vi.stubGlobal('OffscreenCanvas', class {});
  return { decode, worker };
}

beforeEach(() => vi.stubGlobal('Blob', NativeBlob));
afterEach(() => vi.unstubAllGlobals());

describe('opening real encoder fixtures through openPicture', drivenAdapterUnitTests, () => {
  it.each([
    'profile-hdr/pq.avif',
    'profile-hdr/hlg.avif',
    'profile-hdr/animated-pq.avif',
    'profile-hdr/android-xmp.jpg',
    'profile-hdr/android-iso.jpg',
    'profile-jpeg-colors/apple_gainmap_old.jpg',
    'profile-jpeg-colors/apple_gainmap_new.jpg',
  ])('opens %s as a framed HDR source preserving the original bytes', async (file) => {
    const { preview } = stubPreviewWorker();
    const original = new Blob([await fixture(file)]);
    const opened = await openPicture(original, allHdrPolicy, limits, new AbortController().signal);
    expect(opened).toEqual({
      ok: true,
      source: expect.objectContaining({ width: 512, height: 512, preview, original }),
    });
    if (opened.ok) {
      expect('original' in opened.source).toBe(true);
      opened.source.dispose();
    }
  });

  it.each([
    { file: 'profile-jpeg-colors/profile-sdr.jpg', type: 'image/jpeg' },
    { file: '../../../web-e2e/fixtures/profile-small.png', type: 'image/png' },
    { file: '../../../web-e2e/fixtures/profile-transparent-p3.png', type: 'image/png' },
    { file: 'profile-canonical.webp', type: 'image/webp' },
    { file: 'profile-looping.gif', type: 'image/gif' },
  ])('opens $file as a local SDR source', async ({ file, type }) => {
    const { preview } = stubPreviewWorker();
    const opened = await openPicture(
      new Blob([await fixture(file)], { type }),
      picturePolicy,
      limits,
      new AbortController().signal
    );
    expect(opened).toEqual({
      ok: true,
      source: expect.objectContaining({ width: 512, height: 512, preview }),
    });
    if (opened.ok) {
      expect('process' in opened.source).toBe(true);
      opened.source.dispose();
    }
  });

  it.each([
    { file: 'profile-hdr/animated-hlg.avif', message: 'This kind of HDR picture is not supported' },
    { file: 'profile-pq.png', message: 'This kind of HDR picture is not supported' },
    { file: 'profile-hlg.png', message: 'This kind of HDR picture is not supported' },
    { file: 'profile-hdr/still.heic', message: 'HEIC pictures are not supported' },
  ])('refuses $file before decoding', async ({ file, message }) => {
    const { decode, worker } = forbidDecoding();
    const opened = await openPicture(
      new Blob([await fixture(file)]),
      allHdrPolicy,
      limits,
      new AbortController().signal
    );
    expect(opened).toEqual({ ok: false, refusal: expect.stringContaining(message) });
    expect(decode).not.toHaveBeenCalled();
    expect(worker).not.toHaveBeenCalled();
  });

  it.each([
    {
      file: 'profile-animated.png',
      type: 'image/png',
      message: 'Animated PNG pictures are not supported',
    },
    {
      file: 'profile-hdr/sdr.avif',
      type: 'image/avif',
      message: 'Choose a JPEG, PNG, WebP, or GIF picture.',
    },
  ])('rejects $file before decoding', async ({ file, type, message }) => {
    const { decode, worker } = forbidDecoding();
    const opened = await openPicture(
      new Blob([await fixture(file)], { type }),
      allHdrPolicy,
      limits,
      new AbortController().signal
    );
    expect(opened).toMatchObject({ ok: false, error: expect.stringContaining(message) });
    expect(decode).not.toHaveBeenCalled();
    expect(worker).not.toHaveBeenCalled();
  });
});

describe('policy, format, animation, and HDR limits', drivenAdapterUnitTests, () => {
  it('refuses HDR models and sizes outside the policy before decoding', async () => {
    const { decode, worker } = forbidDecoding();
    const pq = new Blob([await fixture('profile-hdr/pq.avif')], { type: 'image/avif' });
    const noModels = {
      ...picturePolicy,
      temporaryInput: { ...picturePolicy.temporaryInput, models: [] },
    };
    expect(await openPicture(pq, noModels, limits, new AbortController().signal)).toEqual({
      ok: false,
      refusal: expect.stringContaining('do not support this kind of HDR picture yet'),
    });
    const tooSmall = {
      ...picturePolicy,
      temporaryInput: { ...picturePolicy.temporaryInput, maxBytes: pq.size - 1 },
    };
    expect(await openPicture(pq, tooSmall, limits, new AbortController().signal)).toEqual({
      ok: false,
      refusal: expect.stringContaining('larger than'),
    });
    expect(decode).not.toHaveBeenCalled();
    expect(worker).not.toHaveBeenCalled();
  });

  it('refuses an animated HDR picture when only still HDR is admitted', async () => {
    const { worker } = forbidDecoding();
    const animated = new Blob([await fixture('profile-hdr/animated-pq.avif')], {
      type: 'image/avif',
    });
    const stillOnly = {
      ...picturePolicy,
      temporaryInput: {
        ...picturePolicy.temporaryInput,
        models: ['pq-avif', 'hlg-avif'] as const,
      },
    };
    expect(await openPicture(animated, stillOnly, limits, new AbortController().signal)).toEqual({
      ok: false,
      refusal:
        'Profile pictures do not support this kind of HDR picture yet. Choose another picture.',
    });
    expect(worker).not.toHaveBeenCalled();
  });

  it('rejects formats excluded by acceptedSourceFormats, untyped/mislabelled files, and misleading bytes', async () => {
    const { decode, worker } = forbidDecoding();
    const jpegOnly = { ...picturePolicy, acceptedSourceFormats: ['image/jpeg'] };
    const pngBytes = await fixture('../../../web-e2e/fixtures/profile-small.png');
    expect(
      await openPicture(
        new Blob([pngBytes], { type: 'image/png' }),
        jpegOnly,
        limits,
        new AbortController().signal
      )
    ).toEqual({
      ok: false,
      error: 'Choose a JPEG picture.',
    });
    // Untyped or mislabelled SDR files are rejected by declared type, not admitted by sniffing.
    expect(
      await openPicture(new Blob([pngBytes]), picturePolicy, limits, new AbortController().signal)
    ).toEqual({
      ok: false,
      error: 'Choose a JPEG, PNG, WebP, or GIF picture.',
    });
    expect(
      await openPicture(
        new Blob([pngBytes], { type: 'image/svg+xml' }),
        picturePolicy,
        limits,
        new AbortController().signal
      )
    ).toEqual({
      ok: false,
      error: 'Choose a JPEG, PNG, WebP, or GIF picture.',
    });
    expect(
      await openPicture(
        new Blob(['<svg/>'], { type: 'image/png' }),
        picturePolicy,
        limits,
        new AbortController().signal
      )
    ).toMatchObject({
      ok: false,
      error: 'Choose a valid JPEG, PNG, WebP, or GIF picture.',
      retryable: true,
    });
    expect(
      await openPicture(
        new Blob(['tiny'], { type: 'image/png' }),
        picturePolicy,
        limits,
        new AbortController().signal
      )
    ).toMatchObject({
      ok: false,
      error: 'Choose a valid JPEG, PNG, WebP, or GIF picture.',
      retryable: true,
    });
    expect(decode).not.toHaveBeenCalled();
    expect(worker).not.toHaveBeenCalled();
  });

  it('explains when a browser cannot preview an HDR picture', async () => {
    vi.stubGlobal('OffscreenCanvas', class {});
    vi.stubGlobal(
      'Worker',
      class {
        onmessage: ((event: MessageEvent) => void) | null = null;
        terminate() {}
        postMessage() {
          queueMicrotask(() =>
            this.onmessage?.(
              new MessageEvent('message', { data: { ok: false, message: 'No AV1' } })
            )
          );
        }
      }
    );
    const pq = new Blob([await fixture('profile-hdr/pq.avif')], { type: 'image/avif' });
    expect(await openPicture(pq, picturePolicy, limits, new AbortController().signal)).toEqual({
      ok: false,
      refusal:
        'This browser cannot show a preview of this HDR picture. Try another browser or choose another picture.',
    });
  });

  it('explains when the chosen file cannot be read', async () => {
    class UnreadableBlob extends Blob {
      override slice() {
        return {
          arrayBuffer: () => Promise.reject(new Error('NotReadableError')),
        } as unknown as Blob;
      }
    }
    expect(
      await openPicture(
        new UnreadableBlob(['data']),
        picturePolicy,
        limits,
        new AbortController().signal
      )
    ).toEqual({
      ok: false,
      refusal: 'Unable to read this picture. Choose it again.',
    });
  });

  it('honors cancellation before container inspection or decoding begins', async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(
      openPicture(
        new Blob([await fixture('profile-hdr/pq.avif')]),
        picturePolicy,
        limits,
        controller.signal
      )
    ).rejects.toMatchObject({ name: 'AbortError' });
  });

  function animatedAvifHeader(width: number, height: number, frames: number) {
    const ispe = Buffer.alloc(12);
    ispe.writeUInt32BE(width, 4);
    ispe.writeUInt32BE(height, 8);
    const stsz = Buffer.alloc(12);
    stsz.writeUInt32BE(frames, 8);
    const stsd = Buffer.concat([Buffer.alloc(8), box('av01', Buffer.alloc(78), nclx(16))]);
    const hdlr = Buffer.concat([Buffer.alloc(8), Buffer.from('pict'), Buffer.alloc(12)]);
    return Buffer.concat([
      avif([box('ispe', ispe), nclx(16)]),
      box(
        'moov',
        box(
          'trak',
          box(
            'mdia',
            box('hdlr', hdlr),
            box('minf', box('stbl', box('stsd', stsd), box('stsz', stsz)))
          )
        )
      ),
    ]);
  }

  it('accepts an animated HDR AVIF at the 95-frame / 25 MP boundary', async () => {
    const { preview } = stubPreviewWorker();
    const original = new Blob([animatedAvifHeader(512, 512, 95)], { type: 'image/avif' });
    const opened = await openPicture(original, picturePolicy, limits, new AbortController().signal);
    expect(opened).toEqual({
      ok: true,
      source: expect.objectContaining({ width: 512, height: 512, preview, original }),
    });
    if (opened.ok) opened.source.dispose();
  });

  it.each([
    { name: 'frame count over 95 at 128x128 (96 frames)', width: 128, height: 128, frames: 96 },
    {
      name: 'sub-512 high frame count (400 frames at 128x128)',
      width: 128,
      height: 128,
      frames: 400,
    },
    {
      name: 'total animated pixels over 25 MP within 95 frames (90 x 540x540)',
      width: 540,
      height: 540,
      frames: 90,
    },
  ])(
    'refuses an animated HDR AVIF with $name before preview decoding',
    async ({ width, height, frames }) => {
      const { worker } = forbidDecoding();
      const original = new Blob([animatedAvifHeader(width, height, frames)], {
        type: 'image/avif',
      });
      expect(
        await openPicture(original, picturePolicy, limits, new AbortController().signal)
      ).toEqual({
        ok: false,
        refusal: expect.stringContaining('This HDR animation is too long or too large'),
      });
      expect(worker).not.toHaveBeenCalled();
    }
  );

  it.each([
    { mode: 'worker', count: 1 },
    { mode: 'worker', count: 2 },
    { mode: 'fallback', count: 1 },
    { mode: 'fallback', count: 2 },
  ])(
    'accepts a still WebP with $count inactive ANIM chunks through $mode',
    async ({ mode, count }) => {
      const canonical = await readFile(
        new URL('../fixtures/profile-canonical.webp', import.meta.url)
      );
      const controls = Buffer.from('414e494d06000000000000000000', 'hex');
      const input = Buffer.concat([canonical, ...Array.from({ length: count }, () => controls)]);
      input.writeUInt32LE(input.length - 8, 4);
      const preview = new Blob(['preview'], { type: 'image/png' });
      const closed = vi.fn();
      const decode = vi.fn(async () => ({ width: 512, height: 512, close: closed }));
      vi.stubGlobal('createImageBitmap', decode);
      vi.stubGlobal('HTMLImageElement', class {});
      vi.stubGlobal('document', {
        createElement: () => ({
          getContext: () => ({ drawImage() {} }),
          toBlob: (callback: (blob: Blob) => void) => callback(preview),
        }),
      });
      vi.stubGlobal('OffscreenCanvas', mode === 'worker' ? class {} : undefined);
      vi.stubGlobal(
        'Worker',
        mode === 'worker'
          ? class {
              onmessage: ((event: MessageEvent) => void) | null = null;
              terminate() {}
              postMessage() {
                queueMicrotask(() =>
                  this.onmessage?.(
                    new MessageEvent('message', {
                      data: { ok: true, blob: preview, width: 512, height: 512 },
                    })
                  )
                );
              }
            }
          : undefined
      );
      const opened = await openPicture(
        new Blob([input], { type: 'image/webp' }),
        picturePolicy,
        limits,
        new AbortController().signal
      );
      expect(opened).toEqual({
        ok: true,
        source: expect.objectContaining({ width: 512, height: 512, preview }),
      });
      expect(decode).toHaveBeenCalledTimes(mode === 'fallback' ? 1 : 0);
      expect(closed).toHaveBeenCalledTimes(mode === 'fallback' ? 1 : 0);
      if (opened.ok) opened.source.dispose();
    }
  );

  it.each(['worker', 'fallback'])('refuses APNG before the %s decoder', async (mode) => {
    const data = await readFile(new URL('../fixtures/profile-animated.png', import.meta.url));
    const decode = vi.fn(() => {
      throw new Error('Source reached the decoder.');
    });
    const worker = vi.fn(
      class {
        constructor() {
          throw new Error('Source reached the worker.');
        }
      }
    );
    vi.stubGlobal('createImageBitmap', decode);
    vi.stubGlobal('Worker', mode === 'worker' ? worker : undefined);
    vi.stubGlobal('OffscreenCanvas', mode === 'worker' ? vi.fn() : undefined);
    expect(
      await openPicture(
        new Blob([data], { type: 'image/png' }),
        picturePolicy,
        limits,
        new AbortController().signal
      )
    ).toMatchObject({
      ok: false,
      error: expect.stringContaining('Animated PNG pictures are not supported'),
      retryable: true,
    });
    expect(decode).not.toHaveBeenCalled();
    expect(worker).not.toHaveBeenCalled();
  });

  it('reads only bounded chunk headers when inspecting a large multi-IDAT PNG', async () => {
    stubPreviewWorker();
    const small = await fixture('../../../web-e2e/fixtures/profile-small.png');
    const idatChunk = pngChunk('IDAT', Buffer.alloc(65536, 1));
    const manyIdats = Array.from({ length: 128 }, () => idatChunk);
    const largePng = new CountedBlob(
      [small.subarray(0, 33), ...manyIdats, small.subarray(small.length - 12)],
      { type: 'image/png' }
    );
    const opened = await openPicture(largePng, picturePolicy, limits, new AbortController().signal);
    expect(opened.ok && 'process' in opened.source).toBe(true);
    // 8 MiB PNG inspected with one 64 KiB header window plus 8-byte IDAT headers (~66 KiB total).
    expect(largePng.bytesRead).toBeLessThan(128 * 1024);
  });

  it('invokes onLocalDecode once for local SDR files and never for HDR, refused, or disallowed types', async () => {
    const { worker } = stubPreviewWorker();
    const events: string[] = [];
    const onLocalDecode = vi.fn(() => {
      events.push('local-decode');
      expect(worker).not.toHaveBeenCalled();
    });
    const png = new Blob([await fixture('../../../web-e2e/fixtures/profile-small.png')], {
      type: 'image/png',
    });
    const openedSdr = await openPicture(
      png,
      picturePolicy,
      limits,
      new AbortController().signal,
      onLocalDecode
    );
    expect(openedSdr.ok && 'process' in openedSdr.source).toBe(true);
    expect(onLocalDecode).toHaveBeenCalledTimes(1);
    expect(events).toEqual(['local-decode']);

    onLocalDecode.mockClear();
    const pq = new Blob([await fixture('profile-hdr/pq.avif')], { type: 'image/avif' });
    const heic = new Blob([await fixture('profile-hdr/still.heic')], { type: 'image/heic' });
    const svg = new Blob(['<svg/>'], { type: 'image/svg+xml' });
    for (const file of [pq, heic, svg]) {
      await openPicture(file, allHdrPolicy, limits, new AbortController().signal, onLocalDecode);
    }
    expect(onLocalDecode).not.toHaveBeenCalled();
  });

  it('invokes onLocalDecode before container validation fails on an invalid local file', async () => {
    const onLocalDecode = vi.fn();
    const invalid = await openPicture(
      new Blob(['<svg/>'], { type: 'image/png' }),
      picturePolicy,
      limits,
      new AbortController().signal,
      onLocalDecode
    );
    expect(invalid).toMatchObject({
      ok: false,
      error: 'Choose a valid JPEG, PNG, WebP, or GIF picture.',
      retryable: true,
    });
    expect(onLocalDecode).toHaveBeenCalledTimes(1);

    onLocalDecode.mockClear();
    const truncatedJpeg = (await fixture('profile-jpeg-colors/profile-sdr.jpg')).subarray(0, -2);
    const badJpeg = await openPicture(
      new Blob([truncatedJpeg], { type: 'image/jpeg' }),
      picturePolicy,
      limits,
      new AbortController().signal,
      onLocalDecode
    );
    expect(badJpeg).toMatchObject({
      ok: false,
      error: 'Choose a valid JPEG picture.',
      retryable: true,
    });
    expect(onLocalDecode).toHaveBeenCalledTimes(1);
  });
});
