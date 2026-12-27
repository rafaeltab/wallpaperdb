import { Blob as NativeBlob } from 'node:buffer';
import { deflateSync } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PictureSelectionPolicy } from '@/features/picture-editor';
import { openPicture } from '@/features/picture-editor/adapters/browser';
import {
  app,
  avif,
  box,
  CountedBlob,
  fixture,
  multiPicture,
  nclx,
  pngChunk,
  profile,
  withChunks,
  withSegments,
  xmp,
} from '../fixtures/picture-containers';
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
const unclearMsg = 'Unable to tell whether this picture is HDR';
const unsupportedMsg = 'This kind of HDR picture is not supported';
const refused = (message: string) => ({ ok: false, refusal: expect.stringContaining(message) });

const adobe = 'xmlns:hdrgm="http://ns.adobe.com/hdr-gain-map/1.0/" hdrgm:Version="1.0">';
const apple = "xmlns:a='urn:com:apple:photo:2020:aux:hdrgainmap'>";
const undefinedType = 0;
const previewType = 0x010002;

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

const open = (bytes: Buffer<ArrayBuffer> | Uint8Array<ArrayBuffer>, policy = allHdrPolicy) =>
  openPicture(new Blob([bytes]), policy, limits, new AbortController().signal);

function ispe(width = 64, height = 64) {
  const data = Buffer.alloc(12);
  data.writeUInt32BE(width, 4);
  data.writeUInt32BE(height, 8);
  return box('ispe', data);
}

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
    const lossless = Buffer.alloc(14);
    lossless.write('VP8L');
    lossless.writeUInt32LE(5, 4);
    lossless[8] = 47;
    lossless.writeUInt32LE(width - 1 + (height - 1) * 16384, 9);
    chunks.push(lossless);
  }
  const header = Buffer.alloc(12);
  header.write('RIFF');
  header.writeUInt32LE(4 + chunks.reduce((size, chunk) => size + chunk.length, 0), 4);
  header.write('WEBP', 8);
  return Buffer.concat([header, ...chunks]);
}

beforeEach(() => {
  vi.stubGlobal('Blob', NativeBlob);
  stubWorker();
});
afterEach(() => vi.unstubAllGlobals());

describe('SDR dimension limits across JPEG, PNG, and WebP', drivenAdapterUnitTests, () => {
  const formats = [
    { name: 'PNG', build: pngHeader },
    { name: 'JPEG', build: jpegHeader },
    { name: 'progressive JPEG', build: (w: number, h: number) => jpegHeader(w, h, true) },
    { name: 'lossy WebP', build: (w: number, h: number) => webpHeader(w, h, 'VP8 ') },
    { name: 'lossless WebP', build: (w: number, h: number) => webpHeader(w, h, 'VP8L') },
    { name: 'extended WebP', build: (w: number, h: number) => webpHeader(w, h, 'VP8X') },
  ];

  it.each(formats)('refuses $name over 100 MP before decoding', async ({ build }) => {
    const decode = vi.fn(() => {
      throw new Error('Source reached the decoder.');
    });
    vi.stubGlobal('createImageBitmap', decode);
    vi.stubGlobal('Worker', undefined);
    expect(await open(build(10001, 10000))).toMatchObject({
      ok: false,
      refusal: expect.stringContaining('100 million pixels'),
    });
    expect(decode).not.toHaveBeenCalled();
  });

  it.each([
    { name: 'PNG width', bytes: pngHeader(20001, 1) },
    { name: 'PNG height', bytes: pngHeader(1, 20001) },
    { name: 'JPEG width', bytes: jpegHeader(20001, 1) },
    { name: 'JPEG height', bytes: jpegHeader(1, 20001) },
    { name: 'WebP canvas width', bytes: webpHeader(20001, 1, 'VP8X') },
    { name: 'WebP canvas height', bytes: webpHeader(1, 20001, 'VP8X') },
  ])('refuses $name over 20,000 px per side before starting a worker', async ({ bytes }) => {
    const worker = vi.fn(
      class {
        constructor() {
          throw new Error('Source reached the worker.');
        }
      }
    );
    vi.stubGlobal('Worker', worker);
    expect(await open(bytes)).toMatchObject({
      ok: false,
      refusal: expect.stringContaining('20,000 pixels per side'),
    });
    expect(worker).not.toHaveBeenCalled();
  });

  it.each(formats)('accepts $name at the 100 MP boundary', async ({ build }) => {
    stubWorker(10000, 10000);
    const result = await open(build(10000, 10000));
    expect(result).toEqual({
      ok: true,
      source: expect.objectContaining({ width: 10000, height: 10000 }),
    });
    if (result.ok) result.source.dispose();
  });

  it.each([pngHeader, jpegHeader])(
    'accepts the exact 20,000-pixel axis boundary',
    async (build) => {
      stubWorker(20000, 1);
      const result = await open(build(20000, 1));
      expect(result).toEqual({
        ok: true,
        source: expect.objectContaining({ width: 20000, height: 1 }),
      });
      if (result.ok) result.source.dispose();
    }
  );

  it('checks the WebP bitstream dimensions even when the extended canvas declares a small image', async () => {
    const bytes = Uint8Array.from(webpHeader(10001, 10000, 'VP8X'));
    bytes.fill(0, 24, 30);
    expect(await open(bytes)).toMatchObject({
      ok: false,
      refusal: expect.stringContaining('100 million pixels'),
    });
  });

  it.each([new Uint8Array([255, 216, 255, 192, 0, 30]), pngHeader(0, 10)])(
    'refuses missing or zero dimensions before decoding',
    async (bytes) => {
      const decode = vi.fn();
      vi.stubGlobal('createImageBitmap', decode);
      vi.stubGlobal('Worker', undefined);
      expect(await open(bytes)).toMatchObject({
        ok: false,
        refusal: expect.stringContaining('valid dimensions'),
      });
      expect(decode).not.toHaveBeenCalled();
    }
  );
});

describe('JPEG container inspection', drivenAdapterUnitTests, () => {
  const jpeg = () => fixture('profile-jpeg-colors/profile-sdr.jpg');

  it.each([false, true])(
    'opens a gain map behind other pictures as HDR (little-endian: %s)',
    async (littleEndian) => {
      const picture = await jpeg();
      const file = multiPicture(
        picture,
        [
          { type: previewType, bytes: picture },
          { type: undefinedType, bytes: picture },
          { type: undefinedType, bytes: withSegments(picture, xmp(apple)) },
        ],
        { littleEndian }
      );
      const opened = await open(file);
      expect(opened.ok && 'original' in opened.source).toBe(true);
    }
  );

  it.each([
    { name: 'preview', type: previewType },
    { name: '8K preview', type: 0x010004 },
    { name: 'depth map', type: undefinedType },
  ])('opens a camera photo with an attached $name as SDR', async ({ type }) => {
    const picture = await jpeg();
    const opened = await open(multiPicture(picture, [{ type, bytes: picture }]));
    expect(opened.ok && 'process' in opened.source).toBe(true);
  });

  it.each([
    { name: 'Adobe XMP', segment: xmp(adobe) },
    { name: 'Apple XMP', segment: xmp(apple) },
    {
      name: 'extended XMP',
      segment: app(225, `http://ns.adobe.com/xmp/extension/\0<x:xmpmeta ${adobe}`),
    },
    { name: 'ISO', segment: app(226, 'urn:iso:std:iso:ts:21496:-1\0') },
  ])('refuses $name that declares a missing gain map', async ({ segment }) => {
    expect(await open(withSegments(await jpeg(), segment))).toEqual(refused(unclearMsg));
  });

  it('refuses unknown, mismatched, or damaged MPF gain-map metadata', async () => {
    const picture = await jpeg();
    const cases = [
      multiPicture(picture, [{ type: 0x050000, bytes: picture }]),
      multiPicture(picture, [{ type: undefinedType, bytes: withSegments(picture, xmp(adobe)) }]),
      multiPicture(withSegments(picture, xmp(adobe)), [
        { type: undefinedType, bytes: withSegments(picture, xmp(apple)) },
      ]),
      multiPicture(picture, [{ type: undefinedType, bytes: picture }], { lostBytes: 1210 }),
      multiPicture(picture, [{ type: undefinedType, bytes: picture }], { lostBytes: 1150 }),
      multiPicture(picture, [{ type: undefinedType, bytes: Buffer.alloc(200) }]),
      withSegments(picture, app(226, Buffer.from('MPF\0', 'latin1'))),
      withSegments(picture, app(226, Buffer.from('MPF\0XX\0*\0\0\0\x08\0\0\0\0', 'latin1'))),
      withSegments(picture, app(226, Buffer.from('MPF\0MM\0*\0\0\0\x08\0\0\0\0', 'latin1'))),
      withSegments(picture, app(226, Buffer.from('MPF\0MM\0*\0\0\xff\xff\0\0\0\0', 'latin1'))),
      withSegments(picture, Buffer.from([255, 255]), xmp(adobe)),
    ];
    for (const file of cases) expect(await open(file)).toEqual(refused(unclearMsg));
  });

  it('ignores a caption that only mentions a gain-map address and refuses HDR ICC across segments', async () => {
    const picture = await jpeg();
    const caption = xmp('><dc:description>http://ns.adobe.com/hdr-gain-map/1.0/</dc:description>');
    const opened = await open(withSegments(picture, caption));
    expect(opened.ok && 'process' in opened.source).toBe(true);

    const icc = profile(16);
    const part = (number: number, bytes: Buffer) =>
      app(226, Buffer.concat([Buffer.from('ICC_PROFILE\0'), Buffer.from([number, 2]), bytes]));
    expect(
      await open(withSegments(picture, part(1, icc.subarray(0, 140)), part(2, icc.subarray(140))))
    ).toEqual(refused(unsupportedMsg));
  });

  it('refuses an ordinary damaged JPEG with a JPEG message rather than an HDR error', async () => {
    expect(await open((await jpeg()).subarray(0, 100))).toMatchObject({
      ok: false,
      refusal: 'Choose a picture with valid dimensions.',
    });
    expect(await open(Buffer.from([255, 216, 255, 224, 0, 0, ...Array(20).fill(0)]))).toMatchObject(
      {
        ok: false,
        refusal: 'Choose a picture with valid dimensions.',
      }
    );
  });
});

describe('PNG and WebP container inspection', drivenAdapterUnitTests, () => {
  const png = () => fixture('../../../web-e2e/fixtures/profile-small.png');
  const iccp = (name: string, icc: Buffer) =>
    pngChunk('iCCP', Buffer.concat([Buffer.from(`${name}\0\0`), icc]));

  it.each([
    {
      name: 'an HDR profile',
      chunk: iccp('Display', deflateSync(profile(18))),
      message: unsupportedMsg,
    },
    {
      name: 'the W3C HDR name',
      chunk: iccp('ITUR_2100_PQ_FULL', Buffer.alloc(4)),
      message: unsupportedMsg,
    },
    {
      name: 'a damaged color code',
      chunk: pngChunk('cICP', Buffer.from([9])),
      message: unclearMsg,
    },
    {
      name: 'HDR brightness without transfer',
      chunk: pngChunk('cLLI', Buffer.alloc(8)),
      message: unclearMsg,
    },
  ])('refuses a PNG with $name', async ({ chunk, message }) => {
    expect(await open(withChunks(await png(), chunk))).toEqual(refused(message));
  });

  it.each([
    { name: 'an SDR profile', chunk: iccp('Display', deflateSync(profile(13))) },
    { name: 'a damaged profile', chunk: iccp('Display', Buffer.from('damaged')) },
    { name: 'an empty profile', chunk: pngChunk('iCCP', Buffer.from('Display')) },
    { name: 'a wide-gamut SDR code', chunk: pngChunk('cICP', Buffer.from([12, 13, 0, 1])) },
  ])('opens a PNG with $name as SDR', async ({ chunk }) => {
    const opened = await open(withChunks(await png(), chunk));
    expect(opened.ok && 'process' in opened.source).toBe(true);
  });

  it('refuses a damaged HDR tag before later chunks, animated HDR PNG, and truncated PNG', async () => {
    const damaged = iccp('Display', deflateSync(profile(16).subarray(0, 146)));
    const later = pngChunk('cICP', Buffer.from([9, 16, 0, 1]));
    expect(await open(withChunks(await png(), damaged, later))).toEqual(refused(unclearMsg));
    const animation = pngChunk('acTL', Buffer.from([0, 0, 0, 2, 0, 0, 0, 0]));
    expect(await open(withChunks(await fixture('profile-pq.png'), animation))).toEqual(
      refused(unsupportedMsg)
    );
    expect(await open((await png()).subarray(0, 30))).toMatchObject({
      ok: false,
      refusal: 'Choose a valid PNG picture.',
    });
    const minimalApng = new Uint8Array(20);
    minimalApng.set([137, 80, 78, 71, 13, 10, 26, 10]);
    minimalApng.set(new TextEncoder().encode('acTL'), 12);
    expect(await open(minimalApng)).toMatchObject(
      refused('Animated PNG pictures are not supported')
    );
  });

  it('handles WebP ICCP HDR, animated VP8X/ANMF consistently, and truncation', async () => {
    const webp = await fixture('profile-canonical.webp');
    const withIccp = (icc: Buffer) => {
      const chunk = Buffer.alloc(8);
      chunk.write('ICCP');
      chunk.writeUInt32LE(icc.length, 4);
      const out = Buffer.concat([webp.subarray(0, 30), chunk, icc, webp.subarray(30)]);
      out.writeUInt32LE(out.length - 8, 4);
      return out;
    };
    expect(await open(withIccp(profile(16)))).toEqual(refused(unsupportedMsg));
    expect(await open(withIccp(profile(16).subarray(0, 146)))).toEqual(refused(unclearMsg));
    const sdrWebp = await open(withIccp(profile(13)));
    expect(sdrWebp.ok && 'process' in sdrWebp.source).toBe(true);

    const anmf = Buffer.concat([webp, Buffer.from('414e4d4600000000', 'hex')]);
    anmf.writeUInt32LE(anmf.length - 8, 4);
    const vp8xAnim = new Uint8Array(30);
    vp8xAnim.set(new TextEncoder().encode('RIFF'), 0);
    vp8xAnim.set(new TextEncoder().encode('WEBPVP8X'), 8);
    vp8xAnim[20] = 2;
    const expectedAnimated =
      'Animated WebP pictures are not supported as an editor source. Choose a GIF to preserve animation.';
    expect(await open(anmf)).toMatchObject({ ok: false, refusal: expectedAnimated });
    expect(await open(vp8xAnim)).toMatchObject({ ok: false, refusal: expectedAnimated });
    expect(await open(webp.subarray(0, 32))).toMatchObject({
      ok: false,
      refusal: 'Choose a picture with valid dimensions.',
    });
    expect(await open(webp.subarray(0, 40))).toMatchObject({
      ok: false,
      refusal: 'Unable to decode this WebP picture.',
    });
  });
});

describe('AVIF container inspection and large-file jumping', drivenAdapterUnitTests, () => {
  const icc = (transfer?: number) => box('colr', Buffer.from('prof'), profile(transfer));

  it.each([false, true])('opens primary HDR AVIF (wide items: %s)', async (wide) => {
    const opened = await open(avif([ispe(), nclx(16)], { wide }));
    expect(opened.ok && 'original' in opened.source).toBe(true);
  });

  it.each([
    { name: 'two transfers', properties: [ispe(), nclx(16), nclx(18)] },
    { name: 'an SDR profile on PQ', properties: [ispe(), nclx(16), icc()] },
    { name: 'HDR brightness on SDR', properties: [ispe(), nclx(13), box('clli', Buffer.alloc(4))] },
    { name: 'no color information', properties: [ispe()] },
  ])('refuses AVIF with $name', async ({ properties }) => {
    expect(await open(avif(properties))).toEqual(refused(unclearMsg));
  });

  it('accepts agreeing HDR profile, treats 1-frame sequence as still, and refuses gain-map/damaged AVIF', async () => {
    const agreeing = await open(avif([ispe(), nclx(18), icc(18)]));
    expect(agreeing.ok && 'original' in agreeing.source).toBe(true);

    const singleFrame = await fixture('profile-hdr/animated-hlg.avif');
    singleFrame.writeUInt32BE(1, singleFrame.indexOf('stsz') + 12);
    const openedStill = await open(singleFrame);
    expect(openedStill.ok && 'original' in openedStill.source).toBe(true);

    for (const wide of [false, true])
      expect(await open(avif([ispe(), nclx(13)], { wide, itemType: 'tmap' }))).toEqual(
        refused(unsupportedMsg)
      );

    const mismatched = await fixture('profile-hdr/animated-pq.avif');
    mismatched[mismatched.indexOf('nclx') + 7] = 18;
    expect(await open(mismatched)).toEqual(refused(unclearMsg));

    for (const length of [24, 100, 240, 300])
      expect(await open((await fixture('profile-hdr/pq.avif')).subarray(0, length))).toEqual(
        refused(unclearMsg)
      );
    for (const type of ['pitm', 'iprp', 'ipco', 'ipma', 'meta']) {
      const file = avif([ispe(), nclx(16)]);
      file.write('free', file.indexOf(type), 'latin1');
      expect(await open(file)).toEqual(refused(unclearMsg));
    }
    for (const type of ['stsd', 'stsz', 'stbl', 'av01']) {
      const file = await fixture('profile-hdr/animated-pq.avif');
      if (type === 'av01') file.writeUInt32BE(4, file.indexOf('av01', file.indexOf('stsd')) - 4);
      else file.write('free', file.indexOf(type), 'latin1');
      expect(await open(file)).toEqual(refused(unclearMsg));
    }
    expect(await open(box('ftyp', Buffer.from('isom\0\0\0\0mp42')))).toMatchObject({
      ok: false,
      refusal: 'Choose a valid JPEG, PNG, WebP, or GIF picture.',
    });
  });

  it('jumps over 32 MiB of pixels to a JPEG gain map or AVIF header without reading them', async () => {
    const pixels = Buffer.alloc(32 * 1024 * 1024, 1);
    const jpeg = await fixture('profile-jpeg-colors/profile-sdr.jpg');
    const photo = Buffer.concat([jpeg.subarray(0, -2), pixels, jpeg.subarray(-2)]);
    const map = withSegments(jpeg, xmp(apple));
    const mpFile = new CountedBlob([multiPicture(photo, [{ type: undefinedType, bytes: map }])]);
    const mpResult = await openPicture(mpFile, picturePolicy, limits, new AbortController().signal);
    expect(mpResult).toEqual({
      ok: false,
      refusal: expect.stringContaining('do not support this kind of HDR picture yet'),
    });
    expect(mpFile.bytesRead).toBeLessThanOrEqual(2 * 65536);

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
      const avifFile = new CountedBlob([avif([ispe(), nclx(16)]), data]);
      const avifResult = await openPicture(
        avifFile,
        allHdrPolicy,
        limits,
        new AbortController().signal
      );
      expect(avifResult.ok && 'original' in avifResult.source).toBe(true);
      expect(avifFile.bytesRead).toBeLessThanOrEqual(65536);
    }
  });
});
