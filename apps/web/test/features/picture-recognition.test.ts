import { deflateSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { recognizePicture } from '@/features/picture-editor/adapters/recognition';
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
import { drivenAdapterUnitTests } from '../helpers/tags';

const recognize = (bytes: Buffer<ArrayBuffer>) =>
  recognizePicture(new Blob([bytes]), new AbortController().signal);

const sdr = { kind: 'sdr' };
const unsupported = { kind: 'refused', reason: 'unsupported-hdr' };
const unclear = { kind: 'refused', reason: 'unclear' };
const hdr = (model: string) => ({ kind: 'hdr', model });

const adobe = 'xmlns:hdrgm="http://ns.adobe.com/hdr-gain-map/1.0/" hdrgm:Version="1.0">';
const apple = "xmlns:a='urn:com:apple:photo:2020:aux:hdrgainmap'>";
const undefinedType = 0;
const previewType = 0x010002;

describe('HDR recognition of real encoder output', drivenAdapterUnitTests, () => {
  it.each([
    { file: 'profile-hdr/pq.avif', expected: hdr('pq-avif') },
    { file: 'profile-hdr/hlg.avif', expected: hdr('hlg-avif') },
    { file: 'profile-hdr/animated-pq.avif', expected: hdr('animated-pq-avif') },
    { file: 'profile-hdr/android-xmp.jpg', expected: hdr('android-gain-map-jpeg') },
    { file: 'profile-hdr/android-iso.jpg', expected: hdr('android-gain-map-jpeg') },
    {
      file: 'profile-jpeg-colors/apple_gainmap_old.jpg',
      expected: hdr('old-apple-gain-map-jpeg'),
    },
    {
      file: 'profile-jpeg-colors/apple_gainmap_new.jpg',
      expected: hdr('new-apple-gain-map-jpeg'),
    },
    { file: 'profile-hdr/animated-hlg.avif', expected: unsupported },
    { file: 'profile-pq.png', expected: unsupported },
    { file: 'profile-hlg.png', expected: unsupported },
    { file: 'profile-hdr/still.heic', expected: { kind: 'refused', reason: 'heic' } },
  ])('recognizes $file', async ({ file, expected }) => {
    expect(await recognize(await fixture(file))).toEqual(expected);
  });

  it.each([
    'profile-jpeg-colors/profile-sdr.jpg',
    '../../../web-e2e/fixtures/profile-small.png',
    '../../../web-e2e/fixtures/profile-transparent-p3.png',
    'profile-canonical.webp',
    'profile-looping.gif',
    'profile-animated.png',
    'profile-hdr/sdr.avif',
  ])('sees no HDR in %s', async (file) => {
    expect(await recognize(await fixture(file))).toEqual(sdr);
  });
});

describe('HDR recognition of JPEG', drivenAdapterUnitTests, () => {
  const jpeg = () => fixture('profile-jpeg-colors/profile-sdr.jpg');

  it.each([false, true])(
    'finds a gain map behind other pictures (little-endian index: %s)',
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
      expect(await recognize(file)).toEqual(hdr('old-apple-gain-map-jpeg'));
    }
  );

  it.each([
    { name: 'preview', type: previewType },
    { name: '8K preview', type: 0x010004 },
    { name: 'depth map', type: undefinedType },
  ])('sees no HDR in a camera photo with an attached $name', async ({ type }) => {
    const picture = await jpeg();
    expect(await recognize(multiPicture(picture, [{ type, bytes: picture }]))).toEqual(sdr);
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
    expect(await recognize(withSegments(await jpeg(), segment))).toEqual(unclear);
  });

  it('refuses an attached gain map in an unknown format', async () => {
    const picture = await jpeg();
    const file = multiPicture(picture, [{ type: 0x050000, bytes: picture }]);
    expect(await recognize(file)).toEqual(unclear);
  });

  it('refuses an Android gain map that the photo itself does not declare', async () => {
    const picture = await jpeg();
    const map = withSegments(picture, xmp(adobe));
    expect(await recognize(multiPicture(picture, [{ type: undefinedType, bytes: map }]))).toEqual(
      unclear
    );
  });

  it('refuses a photo that declares an Android gain map but holds an Apple one', async () => {
    const picture = await jpeg();
    const map = withSegments(picture, xmp(apple));
    const photo = withSegments(picture, xmp(adobe));
    expect(await recognize(multiPicture(photo, [{ type: undefinedType, bytes: map }]))).toEqual(
      unclear
    );
  });

  it.each([
    { name: 'removed', lostBytes: 1210 },
    { name: 'cut off in its header', lostBytes: 1150 },
  ])('refuses a photo whose attached picture was $name', async ({ lostBytes }) => {
    const picture = await jpeg();
    const file = multiPicture(picture, [{ type: undefinedType, bytes: picture }], { lostBytes });
    expect(await recognize(file)).toEqual(unclear);
  });

  it('refuses an index that points at something other than a picture', async () => {
    const picture = await jpeg();
    const file = multiPicture(picture, [{ type: undefinedType, bytes: Buffer.alloc(200) }]);
    expect(await recognize(file)).toEqual(unclear);
  });

  it.each([
    { name: 'empty', index: '' },
    { name: 'of an unknown byte order', index: 'XX\0*\0\0\0\x08\0\0\0\0' },
    { name: 'without a picture list', index: 'MM\0*\0\0\0\x08\0\0\0\0' },
    { name: 'with a directory outside it', index: 'MM\0*\0\0\xff\xff\0\0\0\0' },
  ])('refuses a picture index $name', async ({ index }) => {
    const segment = app(226, Buffer.from(`MPF\0${index}`, 'latin1'));
    expect(await recognize(withSegments(await jpeg(), segment))).toEqual(unclear);
  });

  it('ignores a caption that only mentions a gain-map address', async () => {
    const caption = xmp('><dc:description>http://ns.adobe.com/hdr-gain-map/1.0/</dc:description>');
    expect(await recognize(withSegments(await jpeg(), caption))).toEqual(sdr);
  });

  it('refuses an HDR transfer in a color profile that spans segments', async () => {
    const icc = profile(16);
    const part = (number: number, bytes: Buffer) =>
      app(226, Buffer.concat([Buffer.from(`ICC_PROFILE\0`), Buffer.from([number, 2]), bytes]));
    const file = withSegments(
      await jpeg(),
      part(1, icc.subarray(0, 140)),
      part(2, icc.subarray(140))
    );
    expect(await recognize(file)).toEqual(unsupported);
  });

  it('leaves an ordinary damaged JPEG to the local editor', async () => {
    expect(await recognize((await jpeg()).subarray(0, 100))).toEqual(sdr);
    expect(await recognize(Buffer.from([255, 216, 255, 224, 0, 0, ...Array(20).fill(0)]))).toEqual(
      sdr
    );
  });

  it('reads a declaration behind fill bytes', async () => {
    const file = withSegments(await jpeg(), Buffer.from([255, 255]), xmp(adobe));
    expect(await recognize(file)).toEqual(unclear);
  });
});

describe('HDR recognition of PNG and WebP', drivenAdapterUnitTests, () => {
  const png = () => fixture('../../../web-e2e/fixtures/profile-small.png');
  const iccp = (name: string, icc: Buffer) =>
    pngChunk('iCCP', Buffer.concat([Buffer.from(`${name}\0\0`), icc]));

  it.each([
    {
      name: 'an HDR profile',
      chunk: iccp('Display', deflateSync(profile(18))),
      expected: unsupported,
    },
    {
      name: 'the W3C HDR name',
      chunk: iccp('ITUR_2100_PQ_FULL', Buffer.alloc(4)),
      expected: unsupported,
    },
    { name: 'an SDR profile', chunk: iccp('Display', deflateSync(profile(13))), expected: sdr },
    { name: 'a damaged profile', chunk: iccp('Display', Buffer.from('damaged')), expected: sdr },
    { name: 'an empty profile', chunk: pngChunk('iCCP', Buffer.from('Display')), expected: sdr },
    {
      name: 'a wide-gamut SDR code',
      chunk: pngChunk('cICP', Buffer.from([12, 13, 0, 1])),
      expected: sdr,
    },
    { name: 'a damaged color code', chunk: pngChunk('cICP', Buffer.from([9])), expected: unclear },
    {
      name: 'HDR brightness without an HDR transfer',
      chunk: pngChunk('cLLI', Buffer.alloc(8)),
      expected: unclear,
    },
  ])('judges a PNG with $name', async ({ chunk, expected }) => {
    expect(await recognize(withChunks(await png(), chunk))).toEqual(expected);
  });

  it('refuses a damaged HDR tag, whatever comes after it', async () => {
    const damaged = iccp('Display', deflateSync(profile(16).subarray(0, 146)));
    const later = pngChunk('cICP', Buffer.from([9, 16, 0, 1]));
    expect(await recognize(withChunks(await png(), damaged, later))).toEqual(unclear);
  });

  it('refuses an animated HDR PNG', async () => {
    const animation = pngChunk('acTL', Buffer.from([0, 0, 0, 2, 0, 0, 0, 0]));
    expect(await recognize(withChunks(await fixture('profile-pq.png'), animation))).toEqual(
      unsupported
    );
  });

  it('leaves an ordinary damaged PNG to the local editor', async () => {
    expect(await recognize((await png()).subarray(0, 30))).toEqual(sdr);
  });

  it.each([
    { name: 'an HDR', icc: profile(16), expected: unsupported },
    { name: 'an SDR', icc: profile(13), expected: sdr },
    { name: 'a damaged HDR', icc: profile(16).subarray(0, 146), expected: unclear },
  ])('judges a WebP with $name profile', async ({ icc, expected }) => {
    const webp = await fixture('profile-canonical.webp');
    const chunk = Buffer.alloc(8);
    chunk.write('ICCP');
    chunk.writeUInt32LE(icc.length, 4);
    const file = Buffer.concat([webp.subarray(0, 30), chunk, icc, webp.subarray(30)]);
    expect(await recognize(file)).toEqual(expected);
  });

  it('leaves an ordinary damaged WebP to the local editor', async () => {
    const webp = await fixture('profile-canonical.webp');
    expect(await recognize(webp.subarray(0, 32))).toEqual(sdr);
  });
});

describe('HDR recognition of AVIF', drivenAdapterUnitTests, () => {
  const icc = (transfer?: number) => box('colr', Buffer.from('prof'), profile(transfer));

  it.each([false, true])('reads the primary picture (large item numbers: %s)', async (wide) => {
    expect(await recognize(avif([box('ispe', Buffer.alloc(12)), nclx(16)], { wide }))).toEqual(
      hdr('pq-avif')
    );
  });

  it.each([
    { name: 'two transfers', properties: [nclx(16), nclx(18)] },
    { name: 'an SDR profile on PQ', properties: [nclx(16), icc()] },
    { name: 'HDR brightness on SDR', properties: [nclx(13), box('clli', Buffer.alloc(4))] },
    { name: 'no color information', properties: [] },
  ])('refuses $name', async ({ properties }) => {
    expect(await recognize(avif(properties))).toEqual(unclear);
  });

  it.each([
    { name: 'an agreeing HDR profile', properties: [nclx(18), icc(18)], expected: hdr('hlg-avif') },
    { name: 'only an SDR profile', properties: [icc()], expected: sdr },
  ])('accepts $name', async ({ properties, expected }) => {
    expect(await recognize(avif(properties))).toEqual(expected);
  });

  it.each([false, true])('refuses a gain-map AVIF (large item numbers: %s)', async (wide) => {
    expect(await recognize(avif([nclx(13)], { wide, itemType: 'tmap' }))).toEqual(unsupported);
  });

  it('refuses an animation whose still picture has another transfer', async () => {
    const file = await fixture('profile-hdr/animated-pq.avif');
    const transfer = file.indexOf('nclx') + 7;
    expect(file[transfer]).toBe(16);
    file[transfer] = 18;
    expect(await recognize(file)).toEqual(unclear);
  });

  it('treats a sequence of one frame as a still', async () => {
    const file = await fixture('profile-hdr/animated-hlg.avif');
    const frames = file.indexOf('stsz') + 12;
    expect(file.readUInt32BE(frames)).toBe(3);
    file.writeUInt32BE(1, frames);
    expect(await recognize(file)).toEqual(hdr('hlg-avif'));
  });

  it.each([24, 100, 240, 300])('refuses an AVIF cut off after %i bytes', async (length) => {
    expect(await recognize((await fixture('profile-hdr/pq.avif')).subarray(0, length))).toEqual(
      unclear
    );
  });

  it.each(['pitm', 'iprp', 'ipco', 'ipma', 'meta'])('refuses an AVIF without %s', async (type) => {
    const file = avif([nclx(16)]);
    file.write('free', file.indexOf(type), 'latin1');
    expect(await recognize(file)).toEqual(unclear);
  });

  it.each(['stsd', 'stsz', 'stbl', 'av01'])('refuses an animation without %s', async (type) => {
    const file = await fixture('profile-hdr/animated-pq.avif');
    if (type === 'av01') file.writeUInt32BE(4, file.indexOf('av01', file.indexOf('stsd')) - 4);
    else file.write('free', file.indexOf(type), 'latin1');
    expect(await recognize(file)).toEqual(unclear);
  });

  it('sees no HDR in another container of the same family', async () => {
    expect(await recognize(box('ftyp', Buffer.from('isom\0\0\0\0mp42')))).toEqual(sdr);
  });
});

describe('HDR recognition of large files', drivenAdapterUnitTests, () => {
  const pixels = Buffer.alloc(32 * 1024 * 1024, 1);
  const count = async (parts: Buffer<ArrayBuffer>[]) => {
    const file = new CountedBlob(parts);
    const picture = await recognizePicture(file, new AbortController().signal);
    return { picture, bytesRead: file.bytesRead };
  };

  it('reads an SDR JPEG only up to its pixels', async () => {
    const jpeg = await fixture('profile-jpeg-colors/profile-sdr.jpg');
    const { picture, bytesRead } = await count([jpeg.subarray(0, -2), pixels, jpeg.subarray(-2)]);
    expect(picture).toEqual(sdr);
    expect(bytesRead).toBeLessThanOrEqual(65536);
  });

  it('jumps over the pixels of a photo to its gain map', async () => {
    const jpeg = await fixture('profile-jpeg-colors/profile-sdr.jpg');
    const photo = Buffer.concat([jpeg.subarray(0, -2), pixels, jpeg.subarray(-2)]);
    const map = withSegments(jpeg, xmp(apple));
    const { picture, bytesRead } = await count([
      multiPicture(photo, [{ type: undefinedType, bytes: map }]),
    ]);
    expect(picture).toEqual(hdr('old-apple-gain-map-jpeg'));
    expect(bytesRead).toBeLessThanOrEqual(2 * 65536);
  });

  it.each(['32-bit', '64-bit', 'open-ended'])(
    'jumps over the pixels of an AVIF with a %s size',
    async (size) => {
      const data = {
        '32-bit': box('mdat', pixels),
        '64-bit': Buffer.concat([
          Buffer.from([0, 0, 0, 1]),
          Buffer.from('mdat'),
          Buffer.from([0, 0, 0, 0, 2, 0, 0, 16]),
          pixels,
        ]),
        'open-ended': Buffer.concat([Buffer.alloc(4), Buffer.from('mdat'), pixels]),
      }[size];
      const { picture, bytesRead } = await count([avif([nclx(16)]), data ?? pixels]);
      expect(picture).toEqual(hdr('pq-avif'));
      expect(bytesRead).toBeLessThanOrEqual(65536);
    }
  );

  it('stops reading when it is cancelled', async () => {
    const controller = new AbortController();
    controller.abort();
    const file = new Blob([await fixture('profile-hdr/pq.avif')]);
    await expect(recognizePicture(file, controller.signal)).rejects.toMatchObject({
      name: 'AbortError',
    });
  });

  it('sees no HDR in a file too small to be a picture', async () => {
    expect(await recognize(Buffer.from('tiny'))).toEqual(sdr);
  });
});
