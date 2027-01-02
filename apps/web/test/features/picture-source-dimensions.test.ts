import { Blob as NativeBlob } from 'node:buffer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { openPicture } from '@/features/picture-editor/adapters/browser';
import {
  avif,
  box,
  CountedBlob,
  fixture,
  multiPicture,
  nclx,
  withSegments,
  xmp,
} from '../fixtures/picture-containers';
import { picturePolicy } from '../fixtures/picture-policy';
import { drivenAdapterUnitTests } from '../helpers/tags';

const limits = { maxPixels: 20_000_000, maxDecodedBytes: 80_000_000 };

function stubWorker(width = 64, height = 64) {
  vi.stubGlobal('OffscreenCanvas', class {});
  vi.stubGlobal(
    'Worker',
    class {
      onmessage: ((event: MessageEvent) => void) | null = null;
      terminate() {}
      postMessage() {
        queueMicrotask(() =>
          this.onmessage?.(
            new MessageEvent('message', {
              data: { ok: true, blob: new Blob(['preview']), width, height },
            })
          )
        );
      }
    }
  );
}

const open = (bytes: Buffer<ArrayBuffer> | Uint8Array<ArrayBuffer>, type: string) =>
  openPicture(new Blob([bytes], { type }), picturePolicy, limits, new AbortController().signal);

function pngHeader(width: number, height: number) {
  const bytes = Buffer.alloc(45);
  bytes.set([137, 80, 78, 71, 13, 10, 26, 10]);
  bytes.writeUInt32BE(13, 8);
  bytes.write('IHDR', 12);
  bytes.writeUInt32BE(width, 16);
  bytes.writeUInt32BE(height, 20);
  bytes.write('IEND', 37);
  return bytes;
}

function jpegHeader(width: number, height: number, progressive = false) {
  const bytes = Buffer.from([
    255,
    216,
    255,
    225,
    0,
    4,
    0,
    0,
    255,
    progressive ? 194 : 192,
    0,
    11,
    8,
    0,
    0,
    0,
    0,
    1,
    1,
    17,
    0,
    255,
    217,
  ]);
  bytes.writeUInt16BE(height, 13);
  bytes.writeUInt16BE(width, 15);
  return bytes;
}

function webpLosslessChunk(width: number, height: number) {
  const lossless = Buffer.alloc(14);
  lossless.write('VP8L');
  lossless.writeUInt32LE(5, 4);
  lossless[8] = 47;
  lossless.writeUInt32LE(width - 1 + (height - 1) * 16384, 9);
  return lossless;
}

function webpContainer(chunks: Buffer<ArrayBuffer>[], trailing = Buffer.alloc(0)) {
  const bodySize = chunks.reduce((size, chunk) => size + chunk.length, 0) + trailing.length;
  const header = Buffer.alloc(12);
  header.write('RIFF');
  header.writeUInt32LE(4 + bodySize, 4);
  header.write('WEBP', 8);
  return Buffer.concat([header, ...chunks, trailing]);
}

function webpHeader(width: number, height: number, format: 'VP8 ' | 'VP8L' | 'VP8X') {
  const chunks: Buffer<ArrayBuffer>[] = [];
  if (format === 'VP8X') {
    const extended = Buffer.alloc(18);
    extended.write('VP8X');
    extended.writeUInt32LE(10, 4);
    extended.writeUIntLE(width - 1, 12, 3);
    extended.writeUIntLE(height - 1, 15, 3);
    chunks.push(extended);
  }
  if (format === 'VP8 ') {
    const lossy = Buffer.alloc(18);
    lossy.write('VP8 ');
    lossy.writeUInt32LE(10, 4);
    lossy.set([157, 1, 42], 11);
    lossy.writeUInt16LE(width, 14);
    lossy.writeUInt16LE(height, 16);
    chunks.push(lossy);
  } else {
    chunks.push(webpLosslessChunk(width, height));
  }
  return webpContainer(chunks);
}

beforeEach(() => {
  vi.stubGlobal('Blob', NativeBlob);
  stubWorker();
});
afterEach(() => vi.unstubAllGlobals());

describe('SDR dimension limits across JPEG, PNG, and WebP', drivenAdapterUnitTests, () => {
  const formats = [
    { name: 'PNG', type: 'image/png', build: pngHeader },
    { name: 'JPEG', type: 'image/jpeg', build: jpegHeader },
    {
      name: 'progressive JPEG',
      type: 'image/jpeg',
      build: (w: number, h: number) => jpegHeader(w, h, true),
    },
    {
      name: 'lossy WebP',
      type: 'image/webp',
      build: (w: number, h: number) => webpHeader(w, h, 'VP8 '),
    },
    {
      name: 'lossless WebP',
      type: 'image/webp',
      build: (w: number, h: number) => webpHeader(w, h, 'VP8L'),
    },
    {
      name: 'extended WebP',
      type: 'image/webp',
      build: (w: number, h: number) => webpHeader(w, h, 'VP8X'),
    },
  ];

  it.each(formats)('refuses $name over 100 MP before decoding', async ({ type, build }) => {
    const decode = vi.fn(() => {
      throw new Error('Source reached the decoder.');
    });
    vi.stubGlobal('createImageBitmap', decode);
    vi.stubGlobal('Worker', undefined);
    expect(await open(build(10001, 10000), type)).toMatchObject({
      ok: false,
      error: expect.stringContaining('100 million pixels'),
      retryable: true,
    });
    expect(decode).not.toHaveBeenCalled();
  });

  it.each([
    { name: 'PNG width', type: 'image/png', bytes: pngHeader(20001, 1) },
    { name: 'PNG height', type: 'image/png', bytes: pngHeader(1, 20001) },
    { name: 'JPEG width', type: 'image/jpeg', bytes: jpegHeader(20001, 1) },
    { name: 'JPEG height', type: 'image/jpeg', bytes: jpegHeader(1, 20001) },
    { name: 'WebP canvas width', type: 'image/webp', bytes: webpHeader(20001, 1, 'VP8X') },
    { name: 'WebP canvas height', type: 'image/webp', bytes: webpHeader(1, 20001, 'VP8X') },
  ])('refuses $name over 20,000 px per side before starting a worker', async ({ type, bytes }) => {
    const worker = vi.fn(
      class {
        constructor() {
          throw new Error('Source reached the worker.');
        }
      }
    );
    vi.stubGlobal('Worker', worker);
    expect(await open(bytes, type)).toMatchObject({
      ok: false,
      error: expect.stringContaining('20,000 pixels per side'),
      retryable: true,
    });
    expect(worker).not.toHaveBeenCalled();
  });

  it.each(formats)('accepts $name at the 100 MP boundary', async ({ type, build }) => {
    stubWorker(10000, 10000);
    const result = await open(build(10000, 10000), type);
    expect(result).toEqual({
      ok: true,
      source: expect.objectContaining({ width: 10000, height: 10000 }),
    });
    if (result.ok) result.source.dispose();
  });

  it.each([
    { type: 'image/png', build: pngHeader },
    { type: 'image/jpeg', build: jpegHeader },
  ])('accepts the exact 20,000-pixel axis boundary', async ({ type, build }) => {
    stubWorker(20000, 1);
    const result = await open(build(20000, 1), type);
    expect(result).toEqual({
      ok: true,
      source: expect.objectContaining({ width: 20000, height: 1 }),
    });
    if (result.ok) result.source.dispose();
  });

  it('checks the WebP bitstream dimensions even when the extended canvas declares a small image', async () => {
    const bytes = Uint8Array.from(webpHeader(10001, 10000, 'VP8X'));
    bytes.fill(0, 24, 30);
    expect(await open(bytes, 'image/webp')).toMatchObject({
      ok: false,
      error: expect.stringContaining('100 million pixels'),
      retryable: true,
    });
  });

  it('refuses a WebP whose first bitstream chunk exceeds limits even when a smaller chunk follows', async () => {
    const multiChunk = webpContainer([webpLosslessChunk(10001, 10000), webpLosslessChunk(64, 64)]);
    expect(await open(multiChunk, 'image/webp')).toMatchObject({
      ok: false,
      error: expect.stringContaining('100 million pixels'),
      retryable: true,
    });
  });

  it('refuses a WebP with a malformed VP8X chunk length', async () => {
    const badVp8x = Buffer.alloc(16);
    badVp8x.write('VP8X');
    badVp8x.writeUInt32LE(8, 4);
    expect(
      await open(webpContainer([badVp8x, webpLosslessChunk(64, 64)]), 'image/webp')
    ).toMatchObject({
      ok: false,
      error: 'Choose a picture with valid dimensions.',
      retryable: true,
    });
  });

  it('refuses a WebP with a VP8X chunk not at offset 12 or an oversized VP8X-only canvas', async () => {
    const badLateVp8x = Buffer.alloc(16);
    badLateVp8x.write('VP8X');
    badLateVp8x.writeUInt32LE(8, 4);
    expect(
      await open(webpContainer([webpLosslessChunk(64, 64), badLateVp8x]), 'image/webp')
    ).toMatchObject({
      ok: false,
      error: 'Choose a picture with valid dimensions.',
      retryable: true,
    });
    const oversizedVp8x = Buffer.alloc(18);
    oversizedVp8x.write('VP8X');
    oversizedVp8x.writeUInt32LE(10, 4);
    oversizedVp8x.writeUIntLE(20000, 12, 3);
    oversizedVp8x.writeUIntLE(0, 15, 3);
    expect(await open(webpContainer([oversizedVp8x]), 'image/webp')).toMatchObject({
      ok: false,
      error: expect.stringContaining('20,000 pixels per side'),
      retryable: true,
    });
  });

  it('prefers structural RIFF or malformed-chunk errors over later WebP dimension-limit errors', async () => {
    const badRiff = webpContainer([webpLosslessChunk(10001, 10000)]);
    badRiff.writeUInt32LE(badRiff.length, 4);
    expect(await open(badRiff, 'image/webp')).toMatchObject({
      ok: false,
      error: 'Choose a picture with valid dimensions.',
      retryable: true,
    });

    const badVp8x = Buffer.alloc(16);
    badVp8x.write('VP8X');
    badVp8x.writeUInt32LE(8, 4);
    expect(
      await open(webpContainer([badVp8x, webpLosslessChunk(10001, 10000)]), 'image/webp')
    ).toMatchObject({
      ok: false,
      error: 'Choose a picture with valid dimensions.',
      retryable: true,
    });
  });

  it('refuses a WebP with trailing unparsed bytes inside the RIFF size', async () => {
    const trailing = webpContainer([webpLosslessChunk(64, 64)], Buffer.from([1, 2, 3]));
    expect(await open(trailing, 'image/webp')).toMatchObject({
      ok: false,
      error: 'Choose a picture with valid dimensions.',
      retryable: true,
    });
  });

  it.each([
    { type: 'image/jpeg', bytes: new Uint8Array([255, 216, 255, 192, 0, 30]) },
    { type: 'image/png', bytes: pngHeader(0, 10) },
  ])('refuses missing or zero dimensions before decoding', async ({ type, bytes }) => {
    const decode = vi.fn();
    vi.stubGlobal('createImageBitmap', decode);
    vi.stubGlobal('Worker', undefined);
    expect(await open(bytes, type)).toMatchObject({
      ok: false,
      error: expect.stringContaining('valid dimensions'),
      retryable: true,
    });
    expect(decode).not.toHaveBeenCalled();
  });

  it('stops at the VP8X animation flag without scanning multiple large animated WebP frames', async () => {
    const header = Buffer.alloc(30);
    header.write('RIFF', 0);
    header.write('WEBPVP8X', 8);
    header.writeUInt32LE(10, 16);
    header[20] = 2;
    const filler = Buffer.alloc(128 * 1024, 1);
    filler.write('JUNK', 0);
    filler.writeUInt32LE(filler.length - 8, 4);
    const frame = Buffer.alloc(128 * 1024, 1);
    frame.write('ANMF', 0);
    frame.writeUInt32LE(frame.length - 8, 4);
    const file = new CountedBlob([header, filler, frame, frame], { type: 'image/webp' });
    expect(
      await openPicture(file, picturePolicy, limits, new AbortController().signal)
    ).toMatchObject({
      ok: false,
      error: expect.stringContaining('Animated WebP pictures are not supported'),
    });
    expect(file.bytesRead).toBeLessThanOrEqual(65536);
  });

  it('jumps over 32 MiB of pixels to a JPEG gain map or AVIF header without reading them', async () => {
    const pixels = Buffer.alloc(32 * 1024 * 1024, 1);
    const jpeg = await fixture('profile-jpeg-colors/profile-sdr.jpg');
    const photo = Buffer.concat([jpeg.subarray(0, -2), pixels, jpeg.subarray(-2)]);
    const map = withSegments(jpeg, xmp("xmlns:a='urn:com:apple:photo:2020:aux:hdrgainmap'>"));
    const mpFile = new CountedBlob([multiPicture(photo, [{ type: 0, bytes: map }])]);
    const mpResult = await openPicture(mpFile, picturePolicy, limits, new AbortController().signal);
    expect(mpResult).toEqual({ ok: true, source: expect.objectContaining({ original: mpFile }) });
    if (mpResult.ok) mpResult.source.dispose();
    expect(mpFile.bytesRead).toBeLessThanOrEqual(2 * 65536);

    const ispe = Buffer.alloc(12);
    ispe.writeUInt32BE(64, 4);
    ispe.writeUInt32BE(64, 8);
    for (const data of [
      box('mdat', pixels),
      Buffer.concat([
        Buffer.from([0, 0, 0, 1]),
        Buffer.from('mdat'),
        Buffer.from([0, 0, 0, 0, 2, 0, 0, 16]),
        pixels,
      ]),
      Buffer.concat([Buffer.alloc(4), Buffer.from('mdat'), pixels]),
    ]) {
      const avifFile = new CountedBlob([avif([box('ispe', ispe), nclx(16)]), data]);
      const avifResult = await openPicture(
        avifFile,
        picturePolicy,
        limits,
        new AbortController().signal
      );
      expect(avifResult.ok && 'original' in avifResult.source).toBe(true);
      expect(avifFile.bytesRead).toBeLessThanOrEqual(65536);
    }
  });

  it('refuses a policy-admitted gain-map JPEG exceeding temporaryInput.maxGainMapPixels', async () => {
    const worker = vi.fn();
    const decode = vi.fn();
    vi.stubGlobal('Worker', worker);
    vi.stubGlobal('createImageBitmap', decode);
    const gainMap = new Blob([await fixture('profile-hdr/android-xmp.jpg')], {
      type: 'image/jpeg',
    });
    const tightPixels = {
      ...picturePolicy,
      temporaryInput: {
        ...picturePolicy.temporaryInput,
        models: ['android-gain-map-jpeg'] as const,
        maxGainMapPixels: 1,
      },
    };
    expect(await openPicture(gainMap, tightPixels, limits, new AbortController().signal)).toEqual({
      ok: false,
      refusal: expect.stringContaining('more than 0 million pixels'),
    });
    expect(worker).not.toHaveBeenCalled();
    expect(decode).not.toHaveBeenCalled();
  });

  it.each([
    {
      name: 'has more pixels than Asset crops',
      change: (photo: Buffer) => {
        const sof = photo.indexOf(Buffer.from([255, 192]));
        photo.writeUInt16BE(5001, sof + 5);
        photo.writeUInt16BE(10000, sof + 7);
        return photo;
      },
      message: 'more than 50 million pixels',
    },
    {
      name: 'ends early',
      change: (photo: Buffer) => photo.subarray(0, 30000),
      message: 'Unable to tell whether this picture is HDR',
    },
  ])('refuses an HDR JPEG that $name before decoding a preview', async ({ change, message }) => {
    const worker = vi.fn();
    vi.stubGlobal('Worker', worker);
    const photo = Buffer.from(await fixture('profile-jpeg-colors/apple_gainmap_new.jpg'));
    expect(
      await openPicture(
        new Blob([new Uint8Array(change(photo))], { type: 'image/jpeg' }),
        picturePolicy,
        limits,
        new AbortController().signal
      )
    ).toEqual({ ok: false, refusal: expect.stringContaining(message) });
    expect(worker).not.toHaveBeenCalled();
  });

  it('refuses a gain-map JPEG whose SOF segment is missing or too short', async () => {
    const worker = vi.fn();
    vi.stubGlobal('Worker', worker);
    const photo = Buffer.from(await fixture('profile-jpeg-colors/apple_gainmap_new.jpg'));
    const sof = photo.indexOf(Buffer.from([255, 192]));
    const shortSof = Buffer.from(photo);
    // Replace SOF0 with a short (length 7 < 8) SOF0 plus a COM segment filling the remaining bytes.
    const origLen = photo.readUInt16BE(sof + 2);
    shortSof.writeUInt16BE(7, sof + 2);
    shortSof[sof + 9] = 0xff;
    shortSof[sof + 10] = 0xfe;
    shortSof.writeUInt16BE(origLen - 9, sof + 11);
    expect(
      await openPicture(
        new Blob([new Uint8Array(shortSof)], { type: 'image/jpeg' }),
        picturePolicy,
        limits,
        new AbortController().signal
      )
    ).toEqual({ ok: false, refusal: 'Unable to open this picture. Choose it again.' });
    expect(worker).not.toHaveBeenCalled();
  });

  it('refuses a JPEG whose first SOF segment is too short even when a valid SOF follows', async () => {
    const bytes = new Uint8Array([
      0xff, 0xd8, 0xff, 0xc0, 0x00, 0x07, 0x01, 0x01, 0x01, 0x01, 0x01, 0xff, 0xc0, 0x00, 0x11,
      0x08, 0x00, 0x40, 0x00, 0x40, 0x03, 0x01, 0x11, 0x00, 0x02, 0x11, 0x00, 0x03, 0x11, 0x00,
      0xff, 0xda, 0x00, 0x08, 0x01, 0x01, 0x00, 0x00, 0x3f, 0x00, 0xff, 0xd9,
    ]);
    expect(await open(bytes, 'image/jpeg')).toMatchObject({
      ok: false,
      error: 'Choose a picture with valid dimensions.',
      retryable: true,
    });
  });

  it('invokes onLocalDecode before container validation fails across JPEG, PNG, WebP, and unknown signatures', async () => {
    class ObservedBlob extends Blob {
      readonly onLateRead: () => void;
      constructor(parts: BlobPart[], type: string, onLateRead: () => void) {
        super(parts, { type });
        this.onLateRead = onLateRead;
      }
      override slice(start = 0, end = this.size, type = '') {
        if (start >= 65536) this.onLateRead();
        return super.slice(start, end, type);
      }
    }

    const unknownEvents: string[] = [];
    const unknown = await openPicture(
      new Blob(['<svg/>'], { type: 'image/png' }),
      picturePolicy,
      limits,
      new AbortController().signal,
      () => unknownEvents.push('local-decode')
    );
    unknownEvents.push('returned');
    expect(unknown).toMatchObject({
      ok: false,
      error: 'Choose a valid JPEG, PNG, WebP, or GIF picture.',
      retryable: true,
    });
    expect(unknownEvents).toEqual(['local-decode', 'returned']);

    const jpeg = await fixture('profile-jpeg-colors/profile-sdr.jpg');
    const badJpegBytes = Buffer.concat([jpeg.subarray(0, -2), Buffer.alloc(128 * 1024, 1)]);
    const ihdr = Buffer.alloc(25);
    ihdr.writeUInt32BE(13, 0);
    ihdr.write('IHDR', 4);
    ihdr.writeUInt32BE(64, 8);
    ihdr.writeUInt32BE(64, 12);
    const idat = Buffer.alloc(128 * 1024 + 12);
    idat.writeUInt32BE(128 * 1024, 0);
    idat.write('IDAT', 4);
    const tailChunk = Buffer.alloc(12);
    tailChunk.write('tEXt', 4);
    const badPngBytes = Buffer.concat([
      Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
      ihdr,
      idat,
      tailChunk,
    ]);
    const junk = Buffer.alloc(128 * 1024);
    junk.write('JUNK', 0);
    junk.writeUInt32LE(junk.length - 8, 4);
    const truncatedChunk = Buffer.alloc(8);
    truncatedChunk.write('VP8 ', 0);
    truncatedChunk.writeUInt32LE(100, 4);
    const webpHeader = Buffer.alloc(12);
    webpHeader.write('RIFF', 0);
    webpHeader.writeUInt32LE(4 + junk.length + truncatedChunk.length, 4);
    webpHeader.write('WEBP', 8);
    const badWebpBytes = Buffer.concat([webpHeader, junk, truncatedChunk]);

    for (const { bytes, type, expectedError } of [
      {
        bytes: badJpegBytes,
        type: 'image/jpeg',
        expectedError: 'Choose a valid JPEG picture.',
      },
      {
        bytes: badPngBytes,
        type: 'image/png',
        expectedError: 'Choose a valid PNG picture.',
      },
      {
        bytes: badWebpBytes,
        type: 'image/webp',
        expectedError: 'Unable to decode this WebP picture.',
      },
    ]) {
      const events: string[] = [];
      const result = await openPicture(
        new ObservedBlob([bytes], type, () => {
          if (!events.includes('validate')) events.push('validate');
        }),
        picturePolicy,
        limits,
        new AbortController().signal,
        () => events.push('local-decode')
      );
      events.push('returned');
      expect(result).toMatchObject({ ok: false, error: expectedError, retryable: true });
      expect(events).toEqual(['local-decode', 'validate', 'returned']);
    }
  });

  it('refuses an HDR AVIF with missing or truncated ispe with the open-failure message', async () => {
    const noIspe = new Blob([avif([nclx(16)])], { type: 'image/avif' });
    expect(await openPicture(noIspe, picturePolicy, limits, new AbortController().signal)).toEqual({
      ok: false,
      refusal: 'Unable to open this picture. Choose it again.',
    });
    const shortIspe = new Blob([avif([box('ispe', Buffer.alloc(4)), nclx(16)])], {
      type: 'image/avif',
    });
    expect(
      await openPicture(shortIspe, picturePolicy, limits, new AbortController().signal)
    ).toEqual({
      ok: false,
      refusal: 'Unable to open this picture. Choose it again.',
    });
  });
});
