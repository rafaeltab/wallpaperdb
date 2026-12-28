import { Blob as NativeBlob } from 'node:buffer';
import { deflateSync } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PictureSelectionPolicy } from '@/features/picture-editor';
import { openPicture } from '@/features/picture-editor/adapters/browser';
import {
  app,
  avif,
  box,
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
const localError = (message: string) => ({
  ok: false,
  error: expect.stringContaining(message),
  retryable: true,
});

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

const open = (
  bytes: Buffer<ArrayBuffer> | Uint8Array<ArrayBuffer>,
  type: string,
  policy = allHdrPolicy
) => openPicture(new Blob([bytes], { type }), policy, limits, new AbortController().signal);
const openJpeg = (bytes: Buffer<ArrayBuffer> | Uint8Array<ArrayBuffer>) =>
  open(bytes, 'image/jpeg');
const openPng = (bytes: Buffer<ArrayBuffer> | Uint8Array<ArrayBuffer>) => open(bytes, 'image/png');
const openWebp = (bytes: Buffer<ArrayBuffer> | Uint8Array<ArrayBuffer>) =>
  open(bytes, 'image/webp');
const openAvif = (bytes: Buffer<ArrayBuffer> | Uint8Array<ArrayBuffer>) =>
  open(bytes, 'image/avif');

function ispe(width = 64, height = 64) {
  const data = Buffer.alloc(12);
  data.writeUInt32BE(width, 4);
  data.writeUInt32BE(height, 8);
  return box('ispe', data);
}

beforeEach(() => {
  vi.stubGlobal('Blob', NativeBlob);
  stubWorker();
});
afterEach(() => vi.unstubAllGlobals());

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
      const opened = await openJpeg(file);
      expect(opened.ok && 'original' in opened.source).toBe(true);
    }
  );

  it.each([
    { name: 'preview', type: previewType },
    { name: '8K preview', type: 0x010004 },
    { name: 'depth map', type: undefinedType },
  ])('opens a camera photo with an attached $name as SDR', async ({ type }) => {
    const picture = await jpeg();
    const opened = await openJpeg(multiPicture(picture, [{ type, bytes: picture }]));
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
    expect(await openJpeg(withSegments(await jpeg(), segment))).toEqual(refused(unclearMsg));
  });

  it.each([
    {
      name: 'an unknown gain-map format',
      build: (picture: Buffer) => multiPicture(picture, [{ type: 0x050000, bytes: picture }]),
    },
    {
      name: 'an undeclared Android gain map',
      build: (picture: Buffer) =>
        multiPicture(picture, [{ type: undefinedType, bytes: withSegments(picture, xmp(adobe)) }]),
    },
    {
      name: 'mismatched Android and Apple gain maps',
      build: (picture: Buffer) =>
        multiPicture(withSegments(picture, xmp(adobe)), [
          { type: undefinedType, bytes: withSegments(picture, xmp(apple)) },
        ]),
    },
    {
      name: 'a removed attached picture',
      build: (picture: Buffer) =>
        multiPicture(picture, [{ type: undefinedType, bytes: picture }], { lostBytes: 1210 }),
    },
    {
      name: 'an attached picture cut off in its header',
      build: (picture: Buffer) =>
        multiPicture(picture, [{ type: undefinedType, bytes: picture }], { lostBytes: 1150 }),
    },
    {
      name: 'an index pointing at non-JPEG bytes',
      build: (picture: Buffer) =>
        multiPicture(picture, [{ type: undefinedType, bytes: Buffer.alloc(200) }]),
    },
    {
      name: 'an empty MPF index',
      build: (picture: Buffer) => withSegments(picture, app(226, Buffer.from('MPF\0', 'latin1'))),
    },
    {
      name: 'an MPF index with unknown byte order',
      build: (picture: Buffer) =>
        withSegments(picture, app(226, Buffer.from('MPF\0XX\0*\0\0\0\x08\0\0\0\0', 'latin1'))),
    },
    {
      name: 'an MPF index without a picture list',
      build: (picture: Buffer) =>
        withSegments(picture, app(226, Buffer.from('MPF\0MM\0*\0\0\0\x08\0\0\0\0', 'latin1'))),
    },
    {
      name: 'an MPF index with an out-of-range directory',
      build: (picture: Buffer) =>
        withSegments(picture, app(226, Buffer.from('MPF\0MM\0*\0\0\xff\xff\0\0\0\0', 'latin1'))),
    },
    {
      name: 'a gain-map declaration behind fill bytes',
      build: (picture: Buffer) => withSegments(picture, Buffer.from([255, 255]), xmp(adobe)),
    },
  ])('refuses $name as unclear HDR metadata', async ({ build }) => {
    expect(await openJpeg(build(await jpeg()))).toEqual(refused(unclearMsg));
  });

  it('ignores a caption that only mentions a gain-map address', async () => {
    const caption = xmp('><dc:description>http://ns.adobe.com/hdr-gain-map/1.0/</dc:description>');
    const opened = await openJpeg(withSegments(await jpeg(), caption));
    expect(opened.ok && 'process' in opened.source).toBe(true);
  });

  it('refuses an HDR transfer in a color profile that spans segments', async () => {
    const icc = profile(16);
    const part = (number: number, bytes: Buffer) =>
      app(226, Buffer.concat([Buffer.from('ICC_PROFILE\0'), Buffer.from([number, 2]), bytes]));
    expect(
      await openJpeg(
        withSegments(await jpeg(), part(1, icc.subarray(0, 140)), part(2, icc.subarray(140)))
      )
    ).toEqual(refused(unsupportedMsg));
  });

  it('refuses an ordinary damaged JPEG without reporting an HDR error', async () => {
    expect(await openJpeg((await jpeg()).subarray(0, 100))).toMatchObject(
      localError('Choose a picture with valid dimensions.')
    );
    expect(
      await openJpeg(Buffer.from([255, 216, 255, 224, 0, 0, ...Array(20).fill(0)]))
    ).toMatchObject(localError('Choose a picture with valid dimensions.'));
  });

  it('accepts a multi-scan JPEG with segments between entropy data and EOI', async () => {
    const body = (await jpeg()).subarray(0, -2);
    const comment = Buffer.from([255, 254, 0, 4, 1, 2]);
    const opened = await openJpeg(
      Buffer.concat([body, Buffer.from([255, 255]), comment, Buffer.from([255, 217])])
    );
    expect(opened.ok && 'process' in opened.source).toBe(true);
  });

  it('refuses a JPEG with a truncated segment after entropy data', async () => {
    const body = (await jpeg()).subarray(0, -2);
    expect(await openJpeg(Buffer.concat([body, Buffer.from([255, 254, 0, 9, 1])]))).toMatchObject(
      localError('Choose a valid JPEG picture.')
    );
  });

  it('terminates cleanly when a JPEG shrinks mid-read during EOI scanning', async () => {
    const picture = await jpeg();
    const body = picture.subarray(0, -2);
    class ShrinkingBlob extends Blob {
      override get size() {
        return body.length + 1024;
      }
    }
    expect(
      await openPicture(
        new ShrinkingBlob([body], { type: 'image/jpeg' }),
        allHdrPolicy,
        limits,
        new AbortController().signal
      )
    ).toMatchObject(localError('Choose a valid JPEG picture.'));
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
    expect(await openPng(withChunks(await png(), chunk))).toEqual(refused(message));
  });

  it.each([
    { name: 'an SDR profile', chunk: iccp('Display', deflateSync(profile(13))) },
    { name: 'a damaged profile', chunk: iccp('Display', Buffer.from('damaged')) },
    { name: 'an empty profile', chunk: pngChunk('iCCP', Buffer.from('Display')) },
    { name: 'a wide-gamut SDR code', chunk: pngChunk('cICP', Buffer.from([12, 13, 0, 1])) },
  ])('opens a PNG with $name as SDR', async ({ chunk }) => {
    const opened = await openPng(withChunks(await png(), chunk));
    expect(opened.ok && 'process' in opened.source).toBe(true);
  });

  it('refuses a PNG with a damaged HDR tag before later chunks', async () => {
    const damaged = iccp('Display', deflateSync(profile(16).subarray(0, 146)));
    const later = pngChunk('cICP', Buffer.from([9, 16, 0, 1]));
    expect(await openPng(withChunks(await png(), damaged, later))).toEqual(refused(unclearMsg));
  });

  it('refuses an animated HDR PNG as unsupported HDR', async () => {
    const animation = pngChunk('acTL', Buffer.from([0, 0, 0, 2, 0, 0, 0, 0]));
    expect(await openPng(withChunks(await fixture('profile-pq.png'), animation))).toEqual(
      refused(unsupportedMsg)
    );
  });

  it('refuses a truncated PNG ending in cICP or mDCV without its CRC', async () => {
    const base = (await png()).subarray(0, 33);
    const cicpNoCrc = pngChunk('cICP', Buffer.from([9, 16, 0, 1])).subarray(0, -4);
    expect(await openPng(Buffer.concat([base, cicpNoCrc]))).toEqual(refused(unsupportedMsg));
    const mdcvNoCrc = pngChunk('mDCV', Buffer.alloc(24)).subarray(0, -4);
    expect(await openPng(Buffer.concat([base, mdcvNoCrc]))).toEqual(refused(unclearMsg));
  });

  it('refuses a truncated PNG before decoding', async () => {
    expect(await openPng((await png()).subarray(0, 30))).toMatchObject(
      localError('Choose a valid PNG picture.')
    );
  });

  it('refuses a minimal animated PNG header before decoding', async () => {
    const minimalApng = new Uint8Array(20);
    minimalApng.set([137, 80, 78, 71, 13, 10, 26, 10]);
    minimalApng.set(new TextEncoder().encode('acTL'), 12);
    expect(await openPng(minimalApng)).toMatchObject(
      localError('Animated PNG pictures are not supported')
    );
  });

  const withWebpIccp = async (icc: Buffer) => {
    const webp = await fixture('profile-canonical.webp');
    const chunk = Buffer.alloc(8);
    chunk.write('ICCP');
    chunk.writeUInt32LE(icc.length, 4);
    const out = Buffer.concat([webp.subarray(0, 30), chunk, icc, webp.subarray(30)]);
    out.writeUInt32LE(out.length - 8, 4);
    return out;
  };

  it('refuses a WebP with an HDR ICC profile', async () => {
    expect(await openWebp(await withWebpIccp(profile(16)))).toEqual(refused(unsupportedMsg));
  });

  it('refuses a WebP with a damaged HDR ICC profile', async () => {
    expect(await openWebp(await withWebpIccp(profile(16).subarray(0, 146)))).toEqual(
      refused(unclearMsg)
    );
  });

  it('opens a WebP with an SDR ICC profile as SDR', async () => {
    const opened = await openWebp(await withWebpIccp(profile(13)));
    expect(opened.ok && 'process' in opened.source).toBe(true);
  });

  it('uses one consistent refusal for animated WebP via VP8X flag or ANMF chunk', async () => {
    const webp = await fixture('profile-canonical.webp');
    const anmf = Buffer.concat([webp, Buffer.from('414e4d4600000000', 'hex')]);
    anmf.writeUInt32LE(anmf.length - 8, 4);
    const vp8xAnim = new Uint8Array(30);
    vp8xAnim.set(new TextEncoder().encode('RIFF'), 0);
    vp8xAnim.set(new TextEncoder().encode('WEBPVP8X'), 8);
    vp8xAnim[20] = 2;
    const expected =
      'Animated WebP pictures are not supported as an editor source. Choose a GIF to preserve animation.';
    expect(await openWebp(anmf)).toMatchObject(localError(expected));
    expect(await openWebp(vp8xAnim)).toMatchObject(localError(expected));
  });

  it('refuses a truncated WebP ANMF chunk as animated WebP', async () => {
    const webp = await fixture('profile-canonical.webp');
    const truncatedAnmf = Buffer.concat([webp, Buffer.from('414e4d46ff000000', 'hex')]);
    expect(await openWebp(truncatedAnmf)).toMatchObject(
      localError('Animated WebP pictures are not supported')
    );
  });

  it('refuses a truncated WebP container or chunk', async () => {
    const webp = await fixture('profile-canonical.webp');
    expect(await openWebp(webp.subarray(0, 32))).toMatchObject(
      localError('Choose a picture with valid dimensions.')
    );
    expect(await openWebp(webp.subarray(0, 40))).toMatchObject(
      localError('Unable to decode this WebP picture.')
    );
  });
});

describe('AVIF container inspection', drivenAdapterUnitTests, () => {
  const icc = (transfer?: number) => box('colr', Buffer.from('prof'), profile(transfer));

  it.each([false, true])('opens primary HDR AVIF (wide items: %s)', async (wide) => {
    const opened = await openAvif(avif([ispe(), nclx(16)], { wide }));
    expect(opened.ok && 'original' in opened.source).toBe(true);
  });

  it.each([
    { name: 'two transfers', properties: [ispe(), nclx(16), nclx(18)] },
    { name: 'an SDR profile on PQ', properties: [ispe(), nclx(16), icc()] },
    { name: 'HDR brightness on SDR', properties: [ispe(), nclx(13), box('clli', Buffer.alloc(4))] },
    { name: 'no color information', properties: [ispe()] },
  ])('refuses AVIF with $name', async ({ properties }) => {
    expect(await openAvif(avif(properties))).toEqual(refused(unclearMsg));
  });

  it('opens an AVIF with an agreeing HDR ICC profile', async () => {
    const opened = await openAvif(avif([ispe(), nclx(18), icc(18)]));
    expect(opened.ok && 'original' in opened.source).toBe(true);
  });

  it('treats a single-frame AVIF sequence as a still HDR picture', async () => {
    const singleFrame = await fixture('profile-hdr/animated-hlg.avif');
    singleFrame.writeUInt32BE(1, singleFrame.indexOf('stsz') + 12);
    const opened = await openAvif(singleFrame);
    expect(opened.ok && 'original' in opened.source).toBe(true);
  });

  it.each([false, true])('refuses a gain-map AVIF (wide items: %s)', async (wide) => {
    expect(await openAvif(avif([ispe(), nclx(13)], { wide, itemType: 'tmap' }))).toEqual(
      refused(unsupportedMsg)
    );
  });

  it('refuses an animated AVIF whose still picture declares a different transfer', async () => {
    const mismatched = await fixture('profile-hdr/animated-pq.avif');
    mismatched[mismatched.indexOf('nclx') + 7] = 18;
    expect(await openAvif(mismatched)).toEqual(refused(unclearMsg));
  });

  it.each([24, 100, 240, 300])('refuses an AVIF cut off after %i bytes', async (length) => {
    expect(await openAvif((await fixture('profile-hdr/pq.avif')).subarray(0, length))).toEqual(
      refused(unclearMsg)
    );
  });

  it.each(['pitm', 'iprp', 'ipco', 'ipma', 'meta'])('refuses an AVIF missing %s', async (type) => {
    const file = avif([ispe(), nclx(16)]);
    file.write('free', file.indexOf(type), 'latin1');
    expect(await openAvif(file)).toEqual(refused(unclearMsg));
  });

  it.each(['stsd', 'stsz', 'stbl', 'av01'])('refuses an animated AVIF missing %s', async (type) => {
    const file = await fixture('profile-hdr/animated-pq.avif');
    if (type === 'av01') file.writeUInt32BE(4, file.indexOf('av01', file.indexOf('stsd')) - 4);
    else file.write('free', file.indexOf(type), 'latin1');
    expect(await openAvif(file)).toEqual(refused(unclearMsg));
  });

  it('rejects non-AVIF ISOBMFF containers with an allowed MIME type as invalid local sources', async () => {
    expect(await openPng(box('ftyp', Buffer.from('isom\0\0\0\0mp42')))).toMatchObject(
      localError('Choose a valid JPEG, PNG, WebP, or GIF picture.')
    );
  });
});
