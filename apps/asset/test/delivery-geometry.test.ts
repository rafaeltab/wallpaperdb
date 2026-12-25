import { Effect, Layer, ManagedRuntime } from 'effect';
import sharp from 'sharp';
import { describe, expect, it } from 'vitest';
import {
  orientationCases,
  orientationColors,
  orientationFixture,
  samplePixelGrid,
} from '@wallpaperdb/test-utils/fixtures';
import { limitedTransformer } from './fixtures/native.js';
import {
  AssetReader,
  Catalog,
  AssetDelivery,
  PictureAuthority,
  deliveryLayer,
  type DeliveryLimits,
  type ImageGeometry,
  type ResizeOptions,
} from '../src/capabilities/delivery/index.js';
import { drivenAdapterIntegrationTests } from './helpers/tags.js';

async function request(
  input: Buffer,
  options: ResizeOptions | undefined,
  limits: Partial<DeliveryLimits> = {},
  variant?: Buffer,
  missingOriginal = false,
  storedGeometry?: ImageGeometry
) {
  const stored = Buffer.from(input);
  const remembered = new Map(storedGeometry ? [['original', storedGeometry]] : []);
  const runtime = ManagedRuntime.make(
    deliveryLayer({
      maxResizeWidth: 7680,
      maxResizeHeight: 4320,
      maxOutputPixels: 33177600,
      ...limits,
    }).pipe(
      Layer.provide(
        Layer.mergeAll(
          limitedTransformer({ maxInputPixels: 268402689 }),
          Layer.succeed(Catalog, {
            // Existing rows contain the raw dimensions. No ingestion or catalog rewrite.
            findWallpaper: () =>
              Effect.sync(() => ({
                inspectedGeometry: remembered.get('original'),
                id: 'oriented',
                storageBucket: 'owned-fixtures',
                storageKey: 'original',
                width: 120,
                height: 80,
                fileSizeBytes: input.length,
                mimeType: 'image/png',
              })),
            findSmallestVariant: () =>
              Effect.sync(() =>
                variant
                  ? {
                      inspectedGeometry: remembered.get('variant'),
                      id: 'nominal-variant',
                      storageBucket: 'owned-fixtures',
                      storageKey: 'variant',
                      width: 60,
                      height: 80,
                    }
                  : null
              ),
            rememberGeometry: ({ storageKey }, geometry) =>
              Effect.sync(() => {
                remembered.set(storageKey, geometry);
              }),
            findCurrentPicture: () => Effect.succeed(null),
          }),
          Layer.succeed(AssetReader, {
            read: (asset) =>
              asset.storageKey === 'original' && missingOriginal
                ? Effect.succeed(null)
                : Effect.succeed({
                    close() {},
                    async *[Symbol.asyncIterator]() {
                      const bytes = asset.storageKey === 'variant' ? variant : input;
                      if (!bytes) throw new Error('Missing controlled image');
                      yield bytes;
                    },
                  }),
          }),
          Layer.succeed(PictureAuthority, { isAvailable: () => Effect.succeed(false) })
        )
      )
    )
  );
  const deliver = async () => {
    const result = await runtime.runPromise(
      AssetDelivery.use((d) => d.wallpaper('oriented', options))
    );
    if (result._tag !== 'Found') return result;
    const chunks = [];
    for await (const chunk of result.body) chunks.push(chunk);
    const { body: _consumed, ...outcome } = result;
    return { ...outcome, bytes: Buffer.concat(chunks) };
  };
  try {
    const result = await deliver();
    expect(input).toEqual(stored);
    // Every outcome must be the same once the geometry is remembered.
    expect(await deliver()).toEqual(result);
    if (storedGeometry) expect(remembered.get('original')).not.toEqual(storedGeometry);
    return result;
  } finally {
    expect(input).toEqual(stored);
    await runtime.dispose();
  }
}

describe('stored source geometry and real native output', drivenAdapterIntegrationTests, () => {
  it('rejects the reviewed width40 request when its actual oriented height exceeds 50', async () => {
    const result = await request(
      await orientationFixture('png', 6),
      { width: 40, fit: 'contain' },
      { maxResizeHeight: 50 }
    );
    expect(result).toMatchObject({ _tag: 'Rejected' });
  });
  describe.each([5, 6, 7, 8])('swapped orientation %s', (orientation) => {
    it.each([
      { name: 'height cap', options: { width: 40 }, limits: { maxResizeHeight: 50 } },
      { name: 'width cap', options: { height: 40 }, limits: { maxResizeWidth: 25 } },
      { name: 'pixel budget', options: { width: 40 }, limits: { maxOutputPixels: 2399 } },
    ])('rejects the actual output beyond the $name', async ({ options, limits }) => {
      expect(
        await request(
          await orientationFixture('png', orientation),
          { ...options, fit: 'contain' },
          limits
        )
      ).toMatchObject({ _tag: 'Rejected' });
    });
    it('admits a valid height-only request and emits the dimensions admission used', async () => {
      const result = await request(
        await orientationFixture('png', orientation),
        { height: 40, fit: 'contain' },
        { maxResizeWidth: 30, maxResizeHeight: 50, maxOutputPixels: 1080 }
      );
      if (result._tag !== 'Found') throw new Error('Expected an admitted derivative');
      expect(await sharp(result.bytes).metadata()).toMatchObject({ width: 27, height: 40 });
      expect((await sharp(result.bytes).metadata()).exif).toBeUndefined();
    });
  });
  it('applies oriented no-enlargement geometry and keeps the six expected color blocks', async () => {
    const result = await request(await orientationFixture('png', 6), {
      width: 100,
      fit: 'contain',
    });
    if (result._tag !== 'Found') throw new Error('Expected derivative');
    expect(await sharp(result.bytes).metadata()).toMatchObject({ width: 80, height: 120 });
    expect(await samplePixelGrid(result.bytes, 2, 3)).toEqual([
      [
        [255, 255, 0],
        [255, 0, 0],
      ],
      [
        [255, 0, 255],
        [0, 255, 0],
      ],
      [
        [0, 255, 255],
        [0, 0, 255],
      ],
    ]);
  });
  it('preserves exact original bytes for unchanged and displayed-size original delivery', async () => {
    const input = await orientationFixture('png', 6);
    for (const options of [undefined, { width: 80, height: 120, fit: 'contain' as const }]) {
      const result = await request(input, options, { maxResizeWidth: 50, maxResizeHeight: 50 });
      if (result._tag !== 'Found') throw new Error('Expected original');
      expect(result.bytes).toEqual(input);
      expect(result.fileSizeBytes).toBe(input.length);
    }
  });
  it('transforms a raw-size match instead of bypassing displayed geometry', async () => {
    const result = await request(await orientationFixture('png', 6), {
      width: 120,
      height: 80,
      fit: 'contain',
    });
    if (result._tag !== 'Found') throw new Error('Expected derivative');
    expect(await sharp(result.bytes).metadata()).toMatchObject({ width: 53, height: 80 });
    expect((await sharp(result.bytes).metadata()).orientation).toBeUndefined();
    expect(result.fileSizeBytes).toBeUndefined();
  });
  it.each(['orientation tag', 'nominal bounds'] as const)(
    'rechecks actual variant geometry and safely falls back for %s',
    async (kind) => {
      const candidate = await orientationFixture('png', 6);
      const variant =
        kind === 'orientation tag' ? candidate : await sharp(candidate).rotate().png().toBuffer();
      const result = await request(
        await orientationFixture('png', 'absent'),
        { width: 40, fit: 'contain' },
        { maxResizeHeight: 50 },
        variant
      );
      if (result._tag !== 'Found') throw new Error('Expected a safe original fallback');
      expect(await sharp(result.bytes).metadata()).toMatchObject({ width: 40, height: 27 });
      expect((await sharp(result.bytes).metadata()).exif).toBeUndefined();
    }
  );
  it('delivers retained variant bytes when its original object is absent', async () => {
    const input = await orientationFixture('png', 'absent');
    const variant = await sharp(input).resize(60, 40).png().toBuffer();
    const result = await request(
      input,
      { width: 60, height: 40, fit: 'contain' },
      {},
      variant,
      true
    );
    if (result._tag !== 'Found') throw new Error('Expected retained variant');
    expect(result.bytes).toEqual(variant);
  });
  it.each([
    { missingOriginal: false, width: 60, height: 40 },
    { missingOriginal: true, width: 30, height: 20 },
  ])(
    'uses available source pixels for nominally sufficient variants: %j',
    async ({ missingOriginal, width, height }) => {
      const input = await orientationFixture('png', 'absent');
      const variant = await sharp(input).resize(30, 20).png().toBuffer();
      const result = await request(
        input,
        { width: 60, height: 80, fit: 'contain' },
        {},
        variant,
        missingOriginal
      );
      if (result._tag !== 'Found') throw new Error('Expected available source delivery');
      expect(await sharp(result.bytes).metadata()).toMatchObject({ width, height });
      expect((await sharp(result.bytes).metadata()).exif).toBeUndefined();
      expect(await samplePixelGrid(result.bytes, 3, 2)).toEqual([
        [
          [255, 0, 0],
          [0, 255, 0],
          [0, 0, 255],
        ],
        [
          [255, 255, 0],
          [255, 0, 255],
          [0, 255, 255],
        ],
      ]);
    }
  );
  it.each([
    { options: { width: 40 }, limits: { maxResizeHeight: 50 }, outcome: 'Rejected' },
    { options: { width: 40 }, limits: { maxOutputPixels: 2399 }, outcome: 'Rejected' },
    {
      options: { height: 40 },
      limits: { maxResizeWidth: 30, maxResizeHeight: 50, maxOutputPixels: 1080 },
      outcome: 'Found',
    },
  ])(
    'uses actual retained-variant geometry when the original is missing: %j',
    async ({ options, limits, outcome }) => {
      const result = await request(
        await orientationFixture('png', 'absent'),
        { ...options, fit: 'contain' },
        limits,
        await orientationFixture('png', 6),
        true
      );
      expect(result._tag).toBe(outcome);
      if (result._tag === 'Found') {
        expect(await sharp(result.bytes).metadata()).toMatchObject({ width: 27, height: 40 });
        expect((await sharp(result.bytes).metadata()).exif).toBeUndefined();
      }
    }
  );
  // Each request runs twice, so the second delivery relies on the remembered geometry.
  describe.each(['jpeg', 'progressive jpeg', 'png', 'webp'] as const)(
    '%s camera files',
    (format) => {
      it.each(orientationCases)(
        'delivers orientation $orientation upright from inspected and remembered geometry',
        async ({ orientation, grid }) => {
          const file = await orientationFixture(
            format === 'progressive jpeg' ? 'jpeg' : format,
            orientation
          );
          const input =
            format === 'progressive jpeg'
              ? await sharp(file).keepMetadata().jpeg({ progressive: true, quality: 95 }).toBuffer()
              : file;
          const columns = grid[0].length;
          const result = await request(input, { height: 40, fit: 'contain' });
          if (result._tag !== 'Found') throw new Error('Expected derivative');
          expect(await sharp(result.bytes).metadata()).toMatchObject({
            width: columns === 3 ? 60 : 27,
            height: 40,
          });
          const nearestColor = (pixel: number[]) =>
            Object.entries(orientationColors)
              .map(([name, color]) => ({
                name,
                distance: Math.hypot(...color.map((value, i) => value - (pixel[i] ?? 0))),
              }))
              .sort((a, b) => a.distance - b.distance)[0]?.name;
          const rows = await samplePixelGrid(result.bytes, columns, grid.length);
          expect(rows.map((row) => row.map(nearestColor).join(''))).toEqual(grid);
        }
      );
    }
  );
  it.each([
    ['size', { width: 90, height: 120, requiresOrientation: true }],
    ['orientation', { width: 80, height: 120, requiresOrientation: false }],
  ])('replaces a wrong stored %s it finds while transforming', async (_, wrong) => {
    const input = await orientationFixture('jpeg', 6);
    const options = { width: 60, height: 90, fit: 'cover' } as const;
    const expected = await request(input, options);
    expect(expected._tag).toBe('Found');
    const result = await request(input, options, {}, undefined, false, wrong);
    expect(result).toEqual(expected);
  });
  it('fails for bytes that are not an image', async () => {
    await expect(
      request(Buffer.from('not an image'), { width: 40, fit: 'contain' })
    ).rejects.toMatchObject({ _tag: 'DeliveryUnavailable', operation: 'inspect_image' });
  });
  it('fails for a file cut off inside its header', async () => {
    const file = await orientationFixture('webp', 6);
    await expect(
      request(file.subarray(0, 24), { width: 40, fit: 'contain' })
    ).rejects.toMatchObject({ _tag: 'DeliveryUnavailable', operation: 'inspect_image' });
  });
});
