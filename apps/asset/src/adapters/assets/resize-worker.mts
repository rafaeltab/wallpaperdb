import { isDeepStrictEqual } from 'node:util';
import { pipeline } from 'node:stream/promises';
import sharp from 'sharp';
import { z } from 'zod';
class InvalidImageDimensionsError extends Error {
  readonly _tag = 'InvalidImageDimensionsError';
}
class GeometryMismatchError extends Error {
  readonly _tag = 'GeometryMismatchError';
}
function displayedGeometry({ width, height, orientation = 1 }: sharp.Metadata) {
  if (!width || !height) throw new InvalidImageDimensionsError('Invalid image dimensions');
  const swapsAxes = orientation >= 5 && orientation <= 8;
  return {
    width: swapsAxes ? height : width,
    height: swapsAxes ? width : height,
    requiresOrientation: orientation >= 2 && orientation <= 8,
  };
}
const options = z
  .object({
    width: z.number().int().positive().optional(),
    height: z.number().int().positive().optional(),
    fit: z.enum(['contain', 'cover', 'fill']),
    mimeType: z.string(),
    maxInputPixels: z.number().int().positive(),
    inspect: z.boolean().optional(),
    expected: z
      .object({ width: z.number(), height: z.number(), requiresOrientation: z.boolean() })
      .optional(),
  })
  .parse(JSON.parse(process.argv[2] ?? 'null'));
try {
  const transformer = sharp({
    limitInputPixels: options.maxInputPixels,
    sequentialRead: true,
    failOn: 'none',
  });
  if (options.inspect) {
    const [, metadata] = await Promise.all([
      pipeline(process.stdin, transformer),
      transformer.metadata(),
    ]);
    process.stdout.write(JSON.stringify(displayedGeometry(metadata)));
  } else {
    // Apply EXIF to pixels before crop/resize; default output strips source metadata.
    transformer.rotate();
    transformer.resize(options.width, options.height, {
      fit: options.fit === 'contain' ? 'inside' : options.fit,
      withoutEnlargement: options.fit !== 'fill',
      ...(options.fit === 'cover' ? { position: sharp.strategy.entropy } : {}),
    });
    if (options.mimeType === 'image/jpeg') transformer.jpeg({ quality: 90, progressive: true });
    else if (options.mimeType === 'image/png') transformer.png({ compressionLevel: 6 });
    else if (options.mimeType === 'image/webp') transformer.webp({ quality: 90 });
    if (options.expected) {
      // Sharp buffers streamed input before encoding, so nothing has been written yet.
      const [, metadata] = await Promise.all([
        pipeline(process.stdin, transformer),
        transformer.metadata(),
      ]);
      if (!isDeepStrictEqual(displayedGeometry(metadata), options.expected))
        throw new GeometryMismatchError('Source geometry differs from the expected geometry');
      await pipeline(transformer, process.stdout);
    } else await pipeline(process.stdin, transformer, process.stdout);
  }
} catch (cause) {
  // Native messages can contain input-derived text; export only bounded diagnostic categories.
  const message = cause instanceof Error ? cause.message : '';
  const reason =
    cause instanceof GeometryMismatchError
      ? 'geometry_mismatch'
      : /unsupported image format/i.test(message)
        ? 'unsupported_input'
        : /pixel limit/i.test(message)
          ? 'input_pixel_limit'
          : /corrupt|invalid|bad header|premature|unexpected end/i.test(message)
            ? 'corrupt_image'
            : 'encoding_failed';
  process.stderr.write(reason);
  process.exitCode = 1;
}
