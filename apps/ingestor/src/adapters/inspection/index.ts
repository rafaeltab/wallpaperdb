import { createHash } from 'node:crypto';
import { recordHistogram } from '@wallpaperdb/core/telemetry';
import { Clock, Effect, Layer } from 'effect';
import { fileTypeFromBuffer, type FileTypeResult } from 'file-type';
import sharp from 'sharp';
import {
  ContentInspection,
  type ValidationLimits,
  type ValidationRejection,
} from '../../capabilities/ingestion/index.js';

function classifyImageSignature(
  detected: FileTypeResult | undefined,
  declaredMimeType: string,
  fileSizeBytes: number,
  limits: ValidationLimits
): ValidationRejection | { _tag: 'DetectedImage'; mimeType: string; extension: string } {
  const detectedMimeType = detected?.mime;
  const isApng = detectedMimeType === 'image/apng';
  const mimeType = isApng ? 'image/png' : (detectedMimeType ?? declaredMimeType);
  const fileType = mimeType.startsWith('image/') ? 'image' : 'video';
  const maxFileSizeBytes = fileType === 'image' ? limits.maxFileSizeImage : limits.maxFileSizeVideo;
  if (fileSizeBytes > maxFileSizeBytes)
    return { _tag: 'TooLarge', fileType, fileSizeBytes, maxFileSizeBytes };
  if (!detected || !limits.allowedFormats.includes(mimeType) || fileType !== 'image')
    return { _tag: 'InvalidFormat', mimeType };
  if (isApng) return { _tag: 'UnsupportedAnimation' };
  return { _tag: 'DetectedImage', mimeType, extension: detected.ext };
}

class ImageInspection implements ContentInspection {
  readonly inspect = Effect.fn('ingestion.inspect')(function* (
    bytes: Uint8Array,
    declaredMimeType: string,
    limits: ValidationLimits
  ) {
    const started = yield* Clock.currentTimeMillis;
    const detected = yield* Effect.tryPromise({
      try: () => fileTypeFromBuffer(bytes),
      catch: (cause) => cause,
    }).pipe(
      Effect.tapError((cause) => Effect.logDebug('File signature could not be decoded', { cause })),
      Effect.catch(() => Effect.succeed(undefined))
    );
    const signature = classifyImageSignature(detected, declaredMimeType, bytes.byteLength, limits);
    if (signature._tag !== 'DetectedImage') return signature;
    const { mimeType, extension } = signature;
    const metadataStarted = yield* Clock.currentTimeMillis;
    const dimensions = yield* Effect.tryPromise({
      try: () => sharp(bytes, { limitInputPixels: 268402689, sequentialRead: true }).metadata(),
      catch: (cause) => cause,
    }).pipe(
      Effect.tapError((cause) => Effect.logDebug('Image metadata could not be decoded', { cause })),
      Effect.catch(() => Effect.succeed(undefined))
    );
    if (!dimensions?.width || !dimensions.height)
      return { _tag: 'InvalidFormat', mimeType } as const;
    yield* duration('file_processor.metadata_extraction_duration_ms', metadataStarted);
    if ((dimensions.pages ?? 1) > 1) return { _tag: 'UnsupportedAnimation' } as const;
    if (dimensions.width > limits.maxWidth || dimensions.height > limits.maxHeight)
      return {
        _tag: 'InvalidDimensions',
        width: dimensions.width,
        height: dimensions.height,
        maxWidth: limits.maxWidth,
        maxHeight: limits.maxHeight,
      } as const;
    if (dimensions.width * dimensions.height > limits.maxPixels)
      return {
        _tag: 'TooManyPixels',
        width: dimensions.width,
        height: dimensions.height,
        maxPixels: limits.maxPixels,
      } as const;
    const hashStarted = yield* Clock.currentTimeMillis;
    const contentHash = createHash('sha256').update(bytes).digest('hex');
    yield* duration('file_processor.hash_duration_ms', hashStarted);
    yield* duration('file_processor.total_duration_ms', started);
    return {
      _tag: 'Inspected',
      metadata: {
        mimeType,
        fileType: 'image',
        width: dimensions.width,
        height: dimensions.height,
        fileSizeBytes: bytes.byteLength,
        contentHash,
        extension,
      },
    } as const;
  });
}

const duration = (name: string, started: number) =>
  Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    yield* Effect.try(() => recordHistogram(name, now - started, { 'file.type': 'image' })).pipe(
      Effect.ignore
    );
  });

export const imageInspectionLayer = Layer.succeed(ContentInspection, new ImageInspection());
