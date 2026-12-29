import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Effect, Layer, ManagedRuntime } from 'effect';
import sharp from 'sharp';
import { afterEach, describe, expect, it } from 'vitest';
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
});
