import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Effect, Layer, ManagedRuntime } from 'effect';
import sharp from 'sharp';
import { afterEach, describe, expect, it } from 'vitest';
import { encodeRgbJpeg } from '../src/adapters/image/index.js';
import { nativeWorkLayer } from '../src/adapters/native/index.js';
import { createStagedByteBudget, pictureCropLayer } from '../src/adapters/sources/index.js';
import {
  PictureCrop,
  type PictureCropPixels,
  type SourceFacts,
} from '../src/capabilities/sources/index.js';
import { codes, splitJpegs } from './fixtures/gain-map.js';
import { gainModel, segments } from './fixtures/gain-map-model.js';
import {
  comparePicture,
  displayedPicture,
  type GainMapPicture,
  gainMapPictures,
  joinedPictures,
  privateData,
  withOrientation,
  withProfileOf,
} from './fixtures/gain-map-picture.js';
import { drivenAdapterIntegrationTests } from './helpers/tags.js';

const scratch: string[] = [];
afterEach(async () => {
  await Promise.all(scratch.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

/** Without the HDR tools, which gain-map JPEG does not need. */
async function cropper(maxStagedBytes = 268435456, timeoutMs = 60000) {
  const stagingDir = await mkdtemp(join(tmpdir(), 'gain-map-crop-test-'));
  scratch.push(stagingDir);
  const stagedBudget = createStagedByteBudget(maxStagedBytes);
  const runtime = ManagedRuntime.make(
    pictureCropLayer({ timeoutMs, stagedBudget, stagingDir }).pipe(Layer.provide(nativeWorkLayer()))
  );
  return { runtime, stagingDir, stagedBudget };
}
type Runtime = Awaited<ReturnType<typeof cropper>>['runtime'];

const facts = (
  bytes: Buffer,
  { model }: Pick<GainMapPicture, 'model'>,
  { width, height }: { readonly width: number; readonly height: number },
  orientation = 1
): SourceFacts => ({
  model,
  mimeType: 'image/jpeg',
  width,
  height,
  hasAlpha: false,
  orientation,
  byteLength: bytes.length,
  digest: createHash('sha256').update(bytes).digest('hex'),
});

const crop = (
  runtime: Runtime,
  bytes: Buffer,
  source: SourceFacts,
  pixels: PictureCropPixels,
  { maxOutputBytes = 5242880, size = 512 } = {}
) =>
  runtime.runPromise(
    PictureCrop.use((port) =>
      port.crop({
        bytes: (async function* () {
          yield bytes;
        })(),
        facts: source,
        pixels,
        size,
        maxOutputBytes,
        maxOutputFrames: 1,
      })
    )
  );

const pixelsOf = ([left, top, size]: readonly [number, number, number]): PictureCropPixels => ({
  left,
  top,
  size,
});

async function croppedBytes(...args: Parameters<typeof crop>): Promise<Buffer> {
  const result = await crop(...args);
  if (result.kind !== 'cropped') throw new Error(`Expected a crop, got ${result.kind}`);
  return Buffer.from(result.bytes);
}

const upright = { picture: gainMapPictures[0], size: { width: 384, height: 512 } } as const;

describe('gain-map JPEG picture crop', drivenAdapterIntegrationTests, () => {
  it.each(gainMapPictures)(
    'enlarges a $name crop to a valid canonical HDR picture',
    async (picture) => {
      const { runtime, stagingDir, stagedBudget } = await cropper();
      try {
        const source = readFileSync(picture.path);
        const displayed = await displayedPicture(source);
        const square = [33, 51, 127] as const;
        const result = await crop(
          runtime,
          source,
          facts(source, picture, displayed.sdr),
          pixelsOf(square)
        );
        if (result.kind !== 'cropped') throw new Error(`Expected a crop, got ${result.kind}`);
        const bytes = Buffer.from(result.bytes);
        expect(result.facts).toEqual({
          ...facts(bytes, { model: 'gain-map-iso-jpeg' }, { width: 512, height: 512 }),
        });
        expect(await comparePicture(displayed, square, bytes, picture.gamut)).toEqual({
          sdr: [],
          hdr: [],
        });
        expect(await readdir(stagingDir)).toEqual([]);
        expect(stagedBudget.usedBytes()).toBe(0);
      } finally {
        await runtime.dispose();
      }
    }
  );

  it.each(gainMapPictures)('keeps the whole height of a $name picture', async (picture) => {
    const { runtime } = await cropper();
    try {
      const source = readFileSync(picture.path);
      const displayed = await displayedPicture(source);
      const { width, height } = displayed.sdr;
      const square = [0, 0, Math.min(width, height)] as const;
      const bytes = await croppedBytes(
        runtime,
        source,
        facts(source, picture, displayed.sdr),
        pixelsOf(square)
      );
      expect(await comparePicture(displayed, square, bytes, picture.gamut)).toEqual({
        sdr: [],
        hdr: [],
      });
    } finally {
      await runtime.dispose();
    }
  });

  it.each([2, 3, 4, 5, 6, 7, 8] as const)(
    'crops a picture stored with orientation %i where it is displayed',
    async (orientation) => {
      const { runtime } = await cropper();
      try {
        const picture = gainMapPictures[3];
        const source = withOrientation(readFileSync(picture.path), orientation);
        const displayed = await displayedPicture(source, orientation);
        const square = [40, 17, 151] as const;
        const bytes = await croppedBytes(
          runtime,
          source,
          facts(source, picture, displayed.sdr, orientation),
          pixelsOf(square),
          { size: 128 }
        );
        expect((await sharp(bytes).metadata()).orientation).toBeUndefined();
        expect(await comparePicture(displayed, square, bytes, picture.gamut)).toEqual({
          sdr: [],
          hdr: [],
        });
      } finally {
        await runtime.dispose();
      }
    }
  );

  it('states one gain to ISO, Ultra HDR and Multi-Picture readers', async () => {
    const { runtime } = await cropper();
    try {
      const { picture, size } = upright;
      const source = readFileSync(picture.path);
      const bytes = await croppedBytes(
        runtime,
        source,
        facts(source, picture, size),
        pixelsOf([0, 0, 384])
      );
      const [base = Buffer.alloc(0), map = Buffer.alloc(0), ...more] = splitJpegs(bytes);
      expect(more).toEqual([]);
      const iso = gainModel(base, map);
      const isoSegment = segments(map).find(({ marker }) => marker === 0xe2);
      if (iso.kind !== 'log' || !isoSegment) throw new Error('Expected ISO metadata');
      const ultraHdr = gainModel(
        base,
        Buffer.from(map.toString('latin1').replace('urn:iso:std:iso:ts:21496', 'xxx'), 'latin1')
      );
      expect(iso.family).toBe('iso');
      expect(iso.alternateHeadroom).toBeCloseTo(5895489 / 1048576, 6);
      expect(ultraHdr).toEqual({ ...iso, family: 'ultra-hdr-xmp' });
      expect(base.toString('latin1')).toContain(`Item:Length="${map.length}"`);
      const index = base.indexOf('MPF\0', 0, 'latin1') + 4;
      expect(base.readUInt32BE(index + 54)).toBe(base.length);
      expect(base.readUInt32BE(index + 70)).toBe(map.length);
      expect(index + base.readUInt32BE(index + 74)).toBe(base.length);
      expect(await codes(map)).toMatchObject({ width: 512, height: 512, channels: 3 });
    } finally {
      await runtime.dispose();
    }
  });

  it.each(gainMapPictures)('leaves private data of a $name photo behind', async (picture) => {
    const { runtime } = await cropper();
    try {
      const { bytes: source, markers } = privateData(readFileSync(picture.path));
      for (const marker of markers) expect(source.includes(marker)).toBe(true);
      const { width = 0, height = 0 } = await sharp(source).metadata();
      const bytes = await croppedBytes(
        runtime,
        source,
        facts(source, picture, { width, height }),
        pixelsOf([0, 0, 128])
      );
      for (const marker of [...markers, 'Exif', 'Apple', 'GPS'])
        expect([marker, bytes.includes(marker)]).toEqual([marker, false]);
      expect((await sharp(bytes).metadata()).exif).toBeUndefined();
    } finally {
      await runtime.dispose();
    }
  });

  it('leaves the video of a motion photo behind', async () => {
    const { runtime } = await cropper();
    try {
      const { picture, size } = upright;
      const photo = readFileSync(picture.path);
      const motion = Buffer.concat([photo, Buffer.from('\0\0\0\x18ftypisom PRIVATE-VIDEO')]);
      const square = pixelsOf([0, 0, 128]);
      const bytes = await croppedBytes(runtime, motion, facts(motion, picture, size), square);
      expect(bytes).toEqual(
        await croppedBytes(runtime, photo, facts(photo, picture, size), square)
      );
    } finally {
      await runtime.dispose();
    }
  });

  it('refuses a gain that applies in other primaries than the base', async () => {
    const { runtime } = await cropper();
    try {
      const { picture, size } = upright;
      const [base = Buffer.alloc(0), map = Buffer.alloc(0)] = splitJpegs(
        readFileSync(picture.path)
      );
      const flags = map.indexOf('urn:iso:std:iso:ts:21496:-1\0', 0, 'latin1') + 28 + 4;
      expect(map[flags]).toBe(0x40);
      map[flags] = 0;
      const square = pixelsOf([0, 0, 384]);
      // The map's own profile is sRGB, over a Display P3 base.
      const other = joinedPictures(base, map);
      expect(await crop(runtime, other, facts(other, picture, size), square)).toEqual({
        kind: 'unsupported-source-model',
      });
      const same = joinedPictures(base, withProfileOf(map, base));
      expect(await crop(runtime, same, facts(same, picture, size), square)).toMatchObject({
        kind: 'cropped',
      });
    } finally {
      await runtime.dispose();
    }
  });

  it('reports a result beyond the byte limit', async () => {
    const { runtime, stagingDir } = await cropper();
    try {
      const { picture, size } = upright;
      const source = readFileSync(picture.path);
      expect(
        await crop(runtime, source, facts(source, picture, size), pixelsOf([0, 0, 64]), {
          maxOutputBytes: 1000,
        })
      ).toEqual({ kind: 'output-limit-exceeded' });
      expect(await readdir(stagingDir)).toEqual([]);
    } finally {
      await runtime.dispose();
    }
  });

  it('refuses bytes that are not the verified picture on every retry', async () => {
    const { runtime, stagingDir } = await cropper();
    try {
      const { picture, size } = upright;
      const source = readFileSync(picture.path);
      const other = Buffer.from(source).fill(0, 5000, 5010);
      await expect(
        crop(runtime, other, facts(source, picture, size), pixelsOf([0, 0, 64]))
      ).rejects.toMatchObject({ operation: 'crop-picture', persistent: true });
      expect(await readdir(stagingDir)).toEqual([]);
    } finally {
      await runtime.dispose();
    }
  });

  it('supports gain-map JPEG models without the HDR toolchain', async () => {
    const { runtime } = await cropper();
    try {
      const { picture, size } = upright;
      const source = facts(readFileSync(picture.path), picture, size);
      const supports = (candidate: SourceFacts) =>
        runtime.runPromise(PictureCrop.use((port) => Effect.succeed(port.supports(candidate))));
      for (const model of [
        'gain-map-iso-jpeg',
        'gain-map-ultra-hdr-jpeg',
        'gain-map-apple-jpeg',
        'gain-map-apple-maker-note-jpeg',
      ])
        expect(await supports({ ...source, model })).toBe(true);
      expect(await supports({ ...source, model: 'sdr-jpeg' })).toBe(false);
    } finally {
      await runtime.dispose();
    }
  });

  function hdrP3Icc() {
    const p3 = [
      [0.5151, 0.2412, -0.0011],
      [0.292, 0.6922, 0.0419],
      [0.1571, 0.0666, 0.7841],
    ] as const;
    const tags: [string, Buffer][] = p3.map((xyz, index) => {
      const tag = Buffer.alloc(20);
      tag.write('XYZ ', 0, 'ascii');
      for (const [c, v] of xyz.entries()) tag.writeInt32BE(Math.round(v * 65536), 8 + c * 4);
      return [['rXYZ', 'gXYZ', 'bXYZ'][index] ?? 'xxxx', tag];
    });
    const cicp = Buffer.alloc(12);
    cicp.write('cicp', 0, 'ascii');
    Buffer.from([12, 16, 0, 1]).copy(cicp, 8);
    tags.push(['cicp', cicp]);
    const table = 4 + tags.length * 12;
    let offset = 128 + table;
    const header = Buffer.alloc(128);
    header.write('RGB ', 16, 'ascii');
    header.write('acsp', 36, 'ascii');
    const entries = Buffer.alloc(table);
    entries.writeUInt32BE(tags.length, 0);
    tags.forEach(([sig, data], i) => {
      entries.write(sig, 4 + i * 12, 'ascii');
      entries.writeUInt32BE(offset, 8 + i * 12);
      entries.writeUInt32BE(data.length, 12 + i * 12);
      offset += data.length;
    });
    const profile = Buffer.concat([header, entries, ...tags.map(([, data]) => data)]);
    profile.writeUInt32BE(profile.length, 0);
    return profile;
  }

  function withIccProfile(jpeg: Buffer, profile: Buffer) {
    const marker = Buffer.from('ICC_PROFILE\0', 'latin1');
    const head = Buffer.from([0xff, 0xe2, 0, 0]);
    head.writeUInt16BE(2 + marker.length + 2 + profile.length, 2);
    const segment = Buffer.concat([head, marker, Buffer.from([1, 1]), profile]);
    const at = jpeg.indexOf(marker) - 4;
    const end = at + 2 + jpeg.readUInt16BE(at + 2);
    return Buffer.concat([jpeg.subarray(0, at), segment, jpeg.subarray(end)]);
  }

  function replaceMapXmp(photo: Buffer, from: string, to: string) {
    const [base = Buffer.alloc(0), map = Buffer.alloc(0)] = splitJpegs(photo);
    const start = map.indexOf(Buffer.from('http://ns.adobe.com/xap/1.0/\0', 'latin1')) - 4;
    const end = start + 2 + map.readUInt16BE(start + 2);
    const body = Buffer.from(
      map
        .subarray(start + 4, end)
        .toString('latin1')
        .replace(from, to),
      'latin1'
    );
    const head = Buffer.from([0xff, 0xe1, 0, 0]);
    head.writeUInt16BE(body.length + 2, 2);
    return joinedPictures(
      base,
      Buffer.concat([map.subarray(0, start), head, body, map.subarray(end)])
    );
  }

  it('refuses a gain-map JPEG whose base or map ICC profile signals an HDR transfer', async () => {
    const { runtime } = await cropper();
    try {
      const { picture, size } = upright;
      const [base = Buffer.alloc(0), map = Buffer.alloc(0)] = splitJpegs(
        readFileSync(picture.path)
      );
      const profile = hdrP3Icc();
      const square = pixelsOf([0, 0, 128]);
      const hdrBase = joinedPictures(withIccProfile(base, profile), map);
      expect(await crop(runtime, hdrBase, facts(hdrBase, picture, size), square)).toEqual({
        kind: 'unsupported-source-model',
      });
      const mapOwnPrimaries = Buffer.from(map);
      const flags = mapOwnPrimaries.indexOf('urn:iso:std:iso:ts:21496:-1\0', 0, 'latin1') + 28 + 4;
      mapOwnPrimaries[flags] = 0;
      const hdrMap = joinedPictures(base, withIccProfile(mapOwnPrimaries, profile));
      expect(await crop(runtime, hdrMap, facts(hdrMap, picture, size), square)).toEqual({
        kind: 'unsupported-source-model',
      });
    } finally {
      await runtime.dispose();
    }
  });

  it('handles extreme untrusted headroom and GainMapMax parameters without crashing', async () => {
    const { runtime } = await cropper();
    try {
      const picture = gainMapPictures[1];
      const source = readFileSync(picture.path);
      const { width = 0, height = 0 } = await sharp(source).metadata();
      const size = { width, height };
      const square = pixelsOf([0, 0, 64]);

      const tinyHeadroom = replaceMapXmp(
        source,
        'hdrgm:HDRCapacityMax="3.5"',
        'hdrgm:HDRCapacityMax="0.0000001"'
      );
      const tiny = await crop(runtime, tinyHeadroom, facts(tinyHeadroom, picture, size), square, {
        size: 64,
      });
      expect(tiny).toMatchObject({ kind: 'cropped', facts: { model: 'gain-map-iso-jpeg' } });
      if (tiny.kind === 'cropped') {
        const [outBase = Buffer.alloc(0), outMap = Buffer.alloc(0)] = splitJpegs(
          Buffer.from(tiny.bytes)
        );
        const parsed = gainModel(outBase, outMap);
        expect(parsed.kind === 'log' && parsed.alternateHeadroom > 0).toBe(true);
      }

      const largeHeadroom = replaceMapXmp(
        source,
        'hdrgm:HDRCapacityMax="3.5"',
        'hdrgm:HDRCapacityMax="3000"'
      );
      const large = await crop(
        runtime,
        largeHeadroom,
        facts(largeHeadroom, picture, size),
        square,
        { size: 64 }
      );
      expect(large).toMatchObject({ kind: 'cropped', facts: { model: 'gain-map-iso-jpeg' } });
      if (large.kind === 'cropped') {
        const [outBase = Buffer.alloc(0), outMap = Buffer.alloc(0)] = splitJpegs(
          Buffer.from(large.bytes)
        );
        const parsed = gainModel(outBase, outMap);
        expect(parsed.kind === 'log' && parsed.alternateHeadroom).toBe(3000);
      }

      const overflowHeadroom = replaceMapXmp(
        source,
        'hdrgm:HDRCapacityMax="3.5"',
        'hdrgm:HDRCapacityMax="5000"'
      );
      expect(
        await crop(runtime, overflowHeadroom, facts(overflowHeadroom, picture, size), square, {
          size: 64,
        })
      ).toEqual({ kind: 'unsupported-source-model' });

      const hugeMax = replaceMapXmp(source, '<rdf:li>3.5</rdf:li>', '<rdf:li>1024</rdf:li>');
      expect(
        await crop(runtime, hugeMax, facts(hugeMax, picture, size), square, { size: 64 })
      ).toEqual({ kind: 'unsupported-source-model' });
    } finally {
      await runtime.dispose();
    }
  });

  it('encodes alternating black and white 8x8 blocks within baseline DC limits', async () => {
    const size = 16;
    const data = new Uint8Array(size * size * 3);
    for (let y = 0; y < size; y++)
      for (let x = 0; x < size; x++) {
        const value = ((x >> 3) + (y >> 3)) % 2 === 0 ? 0 : 255;
        data.fill(value, (y * size + x) * 3, (y * size + x + 1) * 3);
      }
    const encoded = encodeRgbJpeg(data, size, { rounds: 6 });
    const decoded = await sharp(Buffer.concat([encoded.head, encoded.image]), { failOn: 'warning' })
      .raw()
      .toBuffer();
    expect(decoded.length).toBe(data.length);
    expect(decoded[0]).toBe(0);
    expect(decoded[8 * 3]).toBe(255);
  });
});
