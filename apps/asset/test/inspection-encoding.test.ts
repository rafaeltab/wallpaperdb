import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import sharp from 'sharp';
import { describe, expect, it } from 'vitest';
import {
  alphaCoverage,
  encodingSignals,
  iccSignals,
  readEncodingSignalsFile,
  readPngCicpFile,
  stripPngMetadataTransform,
} from '../src/adapters/native/index.js';
import { functionalDetailTests } from './helpers/tags.js';

/** Minimal ICC v4 RGB profile carrying only the colorant and optional cicp tags. */
function icc(
  colorants: readonly (readonly [number, number, number])[],
  cicp?: readonly [number, number, number, number]
) {
  const tags: [string, Buffer][] = colorants.map((xyz, index) => {
    const tag = Buffer.alloc(20);
    tag.write('XYZ ', 0, 'ascii');
    for (const [component, value] of xyz.entries())
      tag.writeInt32BE(Math.round(value * 65536), 8 + component * 4);
    return [['rXYZ', 'gXYZ', 'bXYZ'][index] ?? 'xxxx', tag];
  });
  if (cicp) {
    const tag = Buffer.alloc(12);
    tag.write('cicp', 0, 'ascii');
    Buffer.from(cicp).copy(tag, 8);
    tags.push(['cicp', tag]);
  }
  const table = 4 + tags.length * 12;
  let offset = 128 + table;
  const header = Buffer.alloc(128);
  header.write('RGB ', 16, 'ascii');
  header.write('acsp', 36, 'ascii');
  const entries = Buffer.alloc(table);
  entries.writeUInt32BE(tags.length, 0);
  tags.forEach(([signature, data], index) => {
    entries.write(signature, 4 + index * 12, 'ascii');
    entries.writeUInt32BE(offset, 8 + index * 12);
    entries.writeUInt32BE(data.length, 12 + index * 12);
    offset += data.length;
  });
  const profile = Buffer.concat([header, entries, ...tags.map(([, data]) => data)]);
  profile.writeUInt32BE(profile.length, 0);
  return profile;
}
const srgb = [
  [0.436, 0.2225, 0.0139],
  [0.3851, 0.7169, 0.0971],
  [0.143, 0.0606, 0.7139],
] as const;
const p3 = [
  [0.5151, 0.2412, -0.0011],
  [0.292, 0.6922, 0.0419],
  [0.1571, 0.0666, 0.7841],
] as const;
const rec2020 = [
  [0.6735, 0.279, -0.0019],
  [0.1657, 0.6753, 0.03],
  [0.125, 0.0456, 0.7969],
] as const;

function pngChunk(type: string, data: Buffer) {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  return Buffer.concat([length, Buffer.from(type, 'ascii'), data, Buffer.alloc(4)]);
}
/** Inserts an ancillary chunk directly after IHDR; CRCs are not validated by the parser. */
const withPngChunk = (png: Buffer, type: string, data: Buffer) =>
  Buffer.concat([png.subarray(0, 33), pngChunk(type, data), png.subarray(33)]);
function withJpegSegment(jpeg: Buffer, marker: number, data: Buffer) {
  const header = Buffer.from([0xff, marker, 0, 0]);
  header.writeUInt16BE(data.length + 2, 2);
  return Buffer.concat([jpeg.subarray(0, 2), header, data, jpeg.subarray(2)]);
}
const image = (channels: 3 | 4 = 3) =>
  sharp({ create: { width: 4, height: 3, channels, background: '#336699' } });

describe('ICC colorant primaries', functionalDetailTests, () => {
  it('identifies sRGB, Display P3 and Rec. 2020 primaries and leaves others unknown', () => {
    expect(iccSignals(icc(srgb))).toEqual({ gamut: 'srgb', hdr: false });
    expect(iccSignals(icc(p3))).toEqual({ gamut: 'p3', hdr: false });
    expect(iccSignals(icc(rec2020))).toEqual({ gamut: 'rec2020', hdr: false });
    const shifted = srgb.map(([x, y, z]) => [x + 0.01, y, z] as const);
    expect(iccSignals(icc(shifted))).toEqual({ gamut: null, hdr: false });
    expect(iccSignals(icc(srgb.slice(0, 2)))).toEqual({ gamut: null, hdr: false });
    expect(iccSignals(Buffer.from('not an icc profile'))).toEqual({ gamut: null, hdr: false });
  });

  it('recognises PQ and HLG transfer signalling in an ICC cicp tag', () => {
    expect(iccSignals(icc(rec2020, [9, 16, 0, 1]))).toEqual({ gamut: 'rec2020', hdr: true });
    expect(iccSignals(icc(rec2020, [9, 18, 0, 1]))).toEqual({ gamut: 'rec2020', hdr: true });
    expect(iccSignals(icc(srgb, [1, 13, 0, 1]))).toEqual({ gamut: 'srgb', hdr: false });
  });

  it('reads the built-in libvips sRGB and Display P3 profiles', async () => {
    for (const [profile, gamut] of [
      ['srgb', 'srgb'],
      ['p3', 'p3'],
    ] as const) {
      const { icc: embedded } = await sharp(
        await image().withIccProfile(profile).jpeg().toBuffer()
      ).metadata();
      if (!embedded) throw new Error('Expected embedded profile');
      expect(iccSignals(embedded).gamut).toBe(gamut);
    }
  });
});

describe('container encoding signals', functionalDetailTests, () => {
  it('reads PNG sample depth and HDR chunks', async () => {
    const png8 = await image().png().toBuffer();
    expect(encodingSignals('png', png8)).toEqual({ bits: 8, hdr: false, gainMap: false });
    const png16 = await image().toColourspace('rgb16').png().toBuffer();
    expect(encodingSignals('png', png16)).toEqual({ bits: 16, hdr: false, gainMap: false });
    const palette = await image().png({ palette: true, colours: 2 }).toBuffer();
    expect(encodingSignals('png', palette).bits).toBe(8);
    expect(encodingSignals('png', withPngChunk(png8, 'cICP', Buffer.from([9, 16, 0, 1])))).toEqual({
      bits: 8,
      hdr: true,
      gainMap: false,
      gamut: 'rec2020',
    });
    expect(encodingSignals('png', withPngChunk(png8, 'cICP', Buffer.from([1, 13, 0, 1])))).toEqual({
      bits: 8,
      hdr: false,
      gainMap: false,
      gamut: 'srgb',
    });
    expect(encodingSignals('png', withPngChunk(png8, 'cICP', Buffer.from([12, 13, 0, 1])))).toEqual(
      {
        bits: 8,
        hdr: false,
        gainMap: false,
        gamut: 'p3',
      }
    );
    expect(encodingSignals('png', withPngChunk(png8, 'cICP', Buffer.from([2, 13, 0, 1])))).toEqual({
      bits: 8,
      hdr: false,
      gainMap: false,
      gamut: null,
    });
    expect(encodingSignals('png', withPngChunk(png8, 'mDCV', Buffer.alloc(24))).hdr).toBe(true);
  });

  it('ignores truncated PNG chunks', async () => {
    const png8 = await image().png().toBuffer();
    const truncatedIhdr = png8.subarray(0, 8 + 8 + 10);
    expect(encodingSignals('png', truncatedIhdr)).toEqual({
      bits: null,
      hdr: false,
      gainMap: false,
    });
    const truncatedMdcv = Buffer.concat([
      png8.subarray(0, 33),
      Buffer.from([0, 0, 0, 24]),
      Buffer.from('mDCV'),
    ]);
    expect(encodingSignals('png', truncatedMdcv)).toEqual({
      bits: 8,
      hdr: false,
      gainMap: false,
    });
  });

  it('reads JPEG gain-map signalling across APP1, APP2, extended XMP and inter-scan markers', async () => {
    const jpeg = await image().jpeg().toBuffer();
    expect(encodingSignals('jpg', jpeg)).toEqual({ bits: 8, hdr: false, gainMap: false });
    const exifWithHdrgmText = withJpegSegment(
      jpeg,
      0xe1,
      Buffer.from('Exif\0\0hdr-gain-map hdrgainmap hdrgm:Version="1.0"')
    );
    expect(encodingSignals('jpg', exifWithHdrgmText)).toEqual({
      bits: 8,
      hdr: false,
      gainMap: false,
    });
    const mpf = withJpegSegment(jpeg, 0xe2, Buffer.from('MPF\0IIgarbage'));
    expect(encodingSignals('jpg', mpf).gainMap).toBe(true);
    const iso = withJpegSegment(jpeg, 0xe2, Buffer.from('urn:iso:std:iso:ts:21496:-1\0payload'));
    expect(encodingSignals('jpg', iso).gainMap).toBe(true);
    const xmp = withJpegSegment(
      jpeg,
      0xe1,
      Buffer.from(
        'http://ns.adobe.com/xap/1.0/\0<x xmlns:g="http://ns.adobe.com/hdr-gain-map/1.0/"/>'
      )
    );
    expect(encodingSignals('jpg', xmp).gainMap).toBe(true);
    const appleXmp = withJpegSegment(
      jpeg,
      0xe1,
      Buffer.from(
        'http://ns.adobe.com/xap/1.0/\0<x xmlns:ap="http://ns.apple.com/HDRGainMap/1.0/"/>'
      )
    );
    expect(encodingSignals('jpg', appleXmp).gainMap).toBe(true);
    const entityXmp = withJpegSegment(
      jpeg,
      0xe1,
      Buffer.from(
        'http://ns.adobe.com/xap/1.0/\0<x xmlns:a="urn:com:apple:photo:2020:aux:&#x68;drgainmap"/>'
      )
    );
    expect(encodingSignals('jpg', entityXmp).gainMap).toBe(true);
    const extendedBody = Buffer.from('<x xmlns:g="http://ns.adobe.com/hdr-gain-map/1.0/"/>');
    const splitAt = 24;
    const extSegment = (offset: number, slice: Buffer) => {
      const meta = Buffer.alloc(40);
      Buffer.from('0123456789abcdef0123456789abcdef', 'ascii').copy(meta, 0);
      meta.writeUInt32BE(extendedBody.length, 32);
      meta.writeUInt32BE(offset, 36);
      return Buffer.concat([Buffer.from('http://ns.adobe.com/xmp/extension/\0'), meta, slice]);
    };
    const extendedXmp = withJpegSegment(
      withJpegSegment(jpeg, 0xe1, extSegment(splitAt, extendedBody.subarray(splitAt))),
      0xe1,
      extSegment(0, extendedBody.subarray(0, splitAt))
    );
    expect(encodingSignals('jpg', extendedXmp).gainMap).toBe(true);
    const incompleteExtendedXmp = withJpegSegment(
      jpeg,
      0xe1,
      extSegment(0, extendedBody.subarray(0, splitAt))
    );
    expect(encodingSignals('jpg', incompleteExtendedXmp).gainMap).toBe(false);
    // Progressive JPEGs can place APP1/APP2 segments between scans after the first SOS (0xDA).
    const eoi = jpeg.subarray(jpeg.length - 2);
    const interScanApp2 = Buffer.from('urn:iso:std:iso:ts:21496:-1\0payload');
    const app2Header = Buffer.from([0xff, 0xe2, 0, 0]);
    app2Header.writeUInt16BE(interScanApp2.length + 2, 2);
    const progressiveInterScan = Buffer.concat([
      jpeg.subarray(0, jpeg.length - 2),
      Buffer.from([0xff, 0x00]),
      app2Header,
      interScanApp2,
      eoi,
    ]);
    expect(encodingSignals('jpg', progressiveInterScan)).toEqual({
      bits: 8,
      hdr: false,
      gainMap: true,
    });
  });

  it('handles JPEG marker fill bytes, standalone markers and truncated segments', async () => {
    const jpeg = await image().jpeg().toBuffer();
    // ITU-T T.81 allows 0xFF marker fill bytes and standalone markers (TEM/RSTn) before SOF.
    const padded = Buffer.concat([
      jpeg.subarray(0, 2),
      Buffer.from([0xff, 0x01, 0xff, 0xd0, 0xff, 0xff]),
      jpeg.subarray(2),
    ]);
    expect(encodingSignals('jpg', padded)).toEqual({ bits: 8, hdr: false, gainMap: false });
    expect(encodingSignals('jpg', Buffer.from([0xff, 0xd8, 0xff]))).toEqual({
      bits: null,
      hdr: false,
      gainMap: false,
    });
    expect(encodingSignals('jpg', Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x01]))).toEqual({
      bits: null,
      hdr: false,
      gainMap: false,
    });
    expect(encodingSignals('jpg', Buffer.from([0xff, 0xd8, 0xff, 0xe0]))).toEqual({
      bits: null,
      hdr: false,
      gainMap: false,
    });
    // A truncated SOF0 claiming 17 bytes with only 1 payload byte must not be trusted.
    expect(encodingSignals('jpg', Buffer.from([0xff, 0xd8, 0xff, 0xc0, 0x00, 0x11, 0x08]))).toEqual(
      {
        bits: null,
        hdr: false,
        gainMap: false,
      }
    );
    expect(
      encodingSignals(
        'jpg',
        Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xd8, 0x00, 0x02]), jpeg.subarray(2)])
      )
    ).toEqual({
      bits: null,
      hdr: false,
      gainMap: false,
    });
  });

  it('treats WebP samples as 8-bit', async () => {
    const webp = await image().webp().toBuffer();
    expect(encodingSignals('webp', webp)).toEqual({ bits: 8, hdr: false, gainMap: false });
  });
});

describe('alpha coverage', functionalDetailTests, () => {
  it('classifies opaque, binary and fractional alpha across chunk boundaries', () => {
    const coverage = alphaCoverage(255);
    coverage.add(Buffer.from([255, 255]));
    expect(coverage.result()).toBe('opaque');
    coverage.add(Buffer.from([0]));
    expect(coverage.result()).toBe('binary');
    coverage.add(Buffer.from([128]));
    expect(coverage.result()).toBe('fractional');
    const wide = alphaCoverage(65535);
    const value = Buffer.alloc(4);
    value.writeUInt16LE(65535, 0);
    value.writeUInt16LE(0, 2);
    wide.add(value.subarray(0, 1));
    wide.add(value.subarray(1, 3));
    wide.add(value.subarray(3));
    expect(wide.result()).toBe('binary');
    wide.add(Buffer.from([0xfe, 0xff]));
    expect(wide.result()).toBe('fractional');
  });
});

describe('PNG metadata stripping transform', functionalDetailTests, () => {
  const runFilter = async (chunks: readonly Buffer[], preserveCicp?: Buffer) => {
    const out: Buffer[] = [];
    const stream = Readable.from(chunks).pipe(stripPngMetadataTransform(preserveCicp));
    for await (const chunk of stream) out.push(Buffer.from(chunk));
    return Buffer.concat(out);
  };

  it('strips tEXt, iTXt and eXIf across arbitrary chunk splits while preserving image, ICC and cICP chunks', async () => {
    const base = await image().withIccProfile('p3').png().toBuffer();
    const cicpBytes = Buffer.from([12, 13, 0, 1]);
    const withCicp = withPngChunk(base, 'cICP', cicpBytes);

    const decorated = withPngChunk(
      withPngChunk(base, 'tEXt', Buffer.from('Comment\0Secret')),
      'eXIf',
      Buffer.from('ExifSecret')
    );
    const slices: Buffer[] = [];
    for (let offset = 0; offset < decorated.length; offset += 3)
      slices.push(decorated.subarray(offset, offset + 3));
    const filtered = await runFilter(slices, cicpBytes);
    expect(filtered.includes('Secret')).toBe(false);
    expect(filtered.includes('ExifSecret')).toBe(false);
    expect(encodingSignals('png', filtered)).toMatchObject({ gamut: 'p3', hdr: false });
    const meta = await sharp(filtered).metadata();
    expect(meta.format).toBe('png');
    expect(meta.icc).toBeDefined();

    // Avoid duplicating cICP if the stream already carries one.
    const alreadyTagged = await runFilter([withCicp], cicpBytes);
    expect(encodingSignals('png', alreadyTagged)).toMatchObject({ gamut: 'p3', hdr: false });
  });

  it('rejects non-PNG and truncated PNG streams', async () => {
    await expect(runFilter([Buffer.from('not a png stream')])).rejects.toThrow(/Invalid PNG/);
    const base = await image().png().toBuffer();
    await expect(runFilter([base.subarray(0, 20)])).rejects.toThrow(/Truncated PNG/);
  });

  it('scans PNG cICP and JPEG SOF/gain-map signals from files beyond 256 KiB of preceding metadata', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'encoding-file-scan-'));
    try {
      const basePng = await image().png().toBuffer();
      const hugeText = Buffer.concat([Buffer.from('Comment\0'), Buffer.alloc(300_000, 0x41)]);
      const cicpBytes = Buffer.from([12, 13, 0, 1]);
      // Place cICP after a 300 KiB tEXt chunk (beyond any 256 KiB prefix).
      const bigPng = withPngChunk(withPngChunk(basePng, 'cICP', cicpBytes), 'tEXt', hugeText);
      const pngPath = join(dir, 'big.png');
      await writeFile(pngPath, bigPng);
      expect(await readPngCicpFile(pngPath, bigPng.length)).toEqual(cicpBytes);
      expect(await readEncodingSignalsFile('png', pngPath, bigPng.length)).toEqual({
        bits: 8,
        hdr: false,
        gainMap: false,
        gamut: 'p3',
      });

      const hdrPng = withPngChunk(basePng, 'mDCV', Buffer.alloc(24));
      const hdrPngPath = join(dir, 'hdr.png');
      await writeFile(hdrPngPath, hdrPng);
      expect(await readEncodingSignalsFile('png', hdrPngPath, hdrPng.length)).toMatchObject({
        bits: 8,
        hdr: true,
      });

      const notPngPath = join(dir, 'bad.png');
      await writeFile(notPngPath, Buffer.from('not png'));
      expect(await readPngCicpFile(notPngPath, 7)).toBeUndefined();

      // JPEG with >300 KiB of APP2 segments before SOF0 + gain-map XMP/MPF.
      let bigJpeg = await image().jpeg().toBuffer();
      const iccPad = Buffer.concat([Buffer.from('ICC_PROFILE\0\x01\x06'), Buffer.alloc(60_000, 1)]);
      for (let i = 0; i < 6; i++) bigJpeg = withJpegSegment(bigJpeg, 0xe2, iccPad);
      const jpegPath = join(dir, 'big.jpg');
      await writeFile(jpegPath, bigJpeg);
      expect(await readEncodingSignalsFile('jpg', jpegPath, bigJpeg.length)).toEqual({
        bits: 8,
        hdr: false,
        gainMap: false,
      });

      const mpfJpeg = withJpegSegment(bigJpeg, 0xe2, Buffer.from('MPF\0II'));
      const mpfPath = join(dir, 'mpf.jpg');
      await writeFile(mpfPath, mpfJpeg);
      expect(await readEncodingSignalsFile('jpg', mpfPath, mpfJpeg.length)).toMatchObject({
        bits: 8,
        gainMap: true,
      });

      const xmpJpeg = withJpegSegment(
        bigJpeg,
        0xe1,
        Buffer.from(
          'http://ns.adobe.com/xap/1.0/\0<x xmlns:g="http://ns.adobe.com/hdr-gain-map/1.0/"/>'
        )
      );
      const xmpPath = join(dir, 'xmp.jpg');
      await writeFile(xmpPath, xmpJpeg);
      expect(await readEncodingSignalsFile('jpg', xmpPath, xmpJpeg.length)).toMatchObject({
        bits: 8,
        gainMap: true,
      });

      // Multi-window JPEG scan across a 64 KiB boundary with an inter-scan gain-map APP2 whose
      // 0xFF marker byte lands at the exact window edge (offset 65535 from the scan start).
      const noisyRaw = Buffer.alloc(1024 * 1024 * 3);
      for (let i = 0; i < noisyRaw.length; i++) noisyRaw[i] = (i * 2654435761) >>> 24;
      const noisyJpeg = await sharp(noisyRaw, { raw: { width: 1024, height: 1024, channels: 3 } })
        .jpeg({ quality: 92, progressive: true })
        .toBuffer();
      expect(noisyJpeg.length).toBeGreaterThan(200_000);
      const noisyJpegPath = join(dir, 'noisy.jpg');
      await writeFile(noisyJpegPath, noisyJpeg);
      expect(await readEncodingSignalsFile('jpg', noisyJpegPath, noisyJpeg.length)).toEqual({
        bits: 8,
        hdr: false,
        gainMap: false,
      });

      const baseJpeg = await image().jpeg().toBuffer();
      const sos = baseJpeg.indexOf(Buffer.from([0xff, 0xda]));
      const eoi = baseJpeg.subarray(baseJpeg.length - 2);
      const beforeScan = baseJpeg.subarray(0, baseJpeg.length - 2);
      // Place 0xFF of APP2 (0xFF 0xE2) at exact offset 2 + 65535 = 65537 (last byte of first 64 KiB window).
      const targetMarkerOffset = 2 + 65535;
      const padLen = targetMarkerOffset - beforeScan.length;
      expect(sos).toBeGreaterThan(0);
      expect(padLen).toBeGreaterThan(60_000);
      const isoPayload = Buffer.from('urn:iso:std:iso:ts:21496:-1\0payload');
      const app2Head = Buffer.from([0xff, 0xe2, 0, 0]);
      app2Head.writeUInt16BE(isoPayload.length + 2, 2);
      const splitBoundaryJpeg = Buffer.concat([
        beforeScan,
        Buffer.alloc(padLen, 0x11),
        app2Head,
        isoPayload,
        eoi,
      ]);
      expect(splitBoundaryJpeg[targetMarkerOffset]).toBe(0xff);
      expect(splitBoundaryJpeg[targetMarkerOffset + 1]).toBe(0xe2);
      const boundaryPath = join(dir, 'boundary-app2.jpg');
      await writeFile(boundaryPath, splitBoundaryJpeg);
      expect(await readEncodingSignalsFile('jpg', boundaryPath, splitBoundaryJpeg.length)).toEqual(
        encodingSignals('jpg', splitBoundaryJpeg)
      );
      expect(
        await readEncodingSignalsFile('jpg', boundaryPath, splitBoundaryJpeg.length)
      ).toMatchObject({ bits: 8, gainMap: true });

      expect(await readEncodingSignalsFile('webp', jpegPath, bigJpeg.length)).toEqual({
        bits: 8,
        hdr: false,
        gainMap: false,
      });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('reads AVIF pixi depth, nclx primaries and transfer, ICC presence and gain-map items', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'encoding-avif-scan-'));
    const box = (type: string, ...parts: Buffer[]) => {
      const body = Buffer.concat(parts);
      const head = Buffer.alloc(8);
      head.writeUInt32BE(body.length + 8, 0);
      head.write(type, 4, 'ascii');
      return Buffer.concat([head, body]);
    };
    const u16 = (...values: number[]) => {
      const out = Buffer.alloc(values.length * 2);
      for (const [index, value] of values.entries()) out.writeUInt16BE(value, index * 2);
      return out;
    };
    const fullBox = (version = 0) => Buffer.from([version, 0, 0, 0]);
    const scan = async (name: string, bytes: Buffer) => {
      const path = join(dir, name);
      await writeFile(path, bytes);
      return readEncodingSignalsFile('avif', path, bytes.length);
    };
    try {
      expect(await scan('srgb.avif', await image().avif().toBuffer())).toEqual({
        bits: 8,
        hdr: false,
        gainMap: false,
        gamut: 'srgb',
      });
      expect(
        await scan('p3.avif', await image().ensureAlpha(0.5).withIccProfile('p3').avif().toBuffer())
      ).toEqual({ bits: 8, hdr: false, gainMap: false });
      const synthetic = Buffer.concat([
        box('ftyp', Buffer.from('avif')),
        box(
          'meta',
          fullBox(),
          box('iinf', fullBox(), u16(1), box('infe', fullBox(2), u16(1, 0), Buffer.from('tmap'))),
          box(
            'iprp',
            box(
              'ipco',
              box('pixi', fullBox(), Buffer.from([3, 10, 10, 10])),
              box('colr', Buffer.from('nclx'), u16(9, 16, 9), Buffer.from([0x80])),
              box('pixi', fullBox(), Buffer.from([1, 8]))
            )
          )
        ),
      ]);
      expect(await scan('synthetic.avif', synthetic)).toEqual({
        bits: null,
        hdr: true,
        gainMap: true,
        gamut: 'rec2020',
      });
      expect(await scan('truncated.avif', box('ftyp', Buffer.from('avif')))).toEqual({
        bits: null,
        hdr: false,
        gainMap: false,
      });
      const gif = await image().gif().toBuffer();
      expect(await scan('ignored.gif', gif)).toMatchObject({ bits: null });
      const gifPath = join(dir, 'still.gif');
      await writeFile(gifPath, gif);
      expect(await readEncodingSignalsFile('gif', gifPath, gif.length)).toEqual({
        bits: 8,
        hdr: false,
        gainMap: false,
      });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
