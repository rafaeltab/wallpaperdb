import { Readable } from 'node:stream';
import { GetObjectCommand, HeadBucketCommand, S3Client } from '@aws-sdk/client-s3';
import { Clock, Context, Data, Effect, Layer, Metric, Semaphore } from 'effect';
import { resolveOriginalAsset, resolveVariantAsset } from '@wallpaperdb/asset-core/assets';
import { encodeImage, inspectImage } from './process.js';
import { storeVariant } from './storage.js';
import {
  GenerationUnavailable,
  VariantImages,
  variantAssetReference,
  type GenerationInput,
  type GeneratedVariant,
  type ResolutionPreset,
} from '../../capabilities/generation/index.js';

class VariantImageError extends Data.TaggedError('VariantImageError')<{
  readonly message: string;
}> {}

export interface ImageConfig {
  readonly endpoint: string;
  readonly region: string;
  readonly accessKeyId: string;
  readonly secretAccessKey: string;
  readonly bucket: string;
  readonly jpegQuality: number;
  readonly pngCompressionLevel: number;
  readonly webpQuality: number;
}

export interface ImageHealth {
  check(): Effect.Effect<boolean>;
}
export const ImageHealth = Context.Service<ImageHealth>(
  'wallpaperdb.variant-generator.image.ImageHealth'
);

// Match the largest image accepted by Ingestor; enforce this independently of S3 metadata.
const maxImageBytes = 50 * 1024 * 1024;

const request = <A>(operation: string, send: (signal: AbortSignal) => Promise<A>) =>
  Effect.tryPromise({
    try: send,
    catch: (cause) => new GenerationUnavailable({ operation, cause }),
  }).pipe(
    Effect.tapError((error) =>
      Effect.logError('Image operation failed', {
        operation,
        cause: error.cause,
      })
    )
  );

class StoredVariantImages implements VariantImages {
  constructor(
    private readonly client: S3Client,
    private readonly nativeWork: Semaphore.Semaphore,
    private readonly config: ImageConfig
  ) {}

  private readonly readSource = Effect.fn('variant-generation.image.read-source')(function* (
    this: StoredVariantImages,
    input: GenerationInput
  ) {
    const storage = input.storage;
    const original =
      'owner' in storage
        ? yield* request('resolve-original', async () => {
            if (storage.id !== input.wallpaperId)
              throw new VariantImageError({ message: 'Original reference identity mismatch' });
            return resolveOriginalAsset(storage, input.mimeType, this.config.bucket);
          })
        : storage;
    const bytes = yield* request('read-image', async (abortSignal) => {
      const response = await this.client.send(
        new GetObjectCommand({ Bucket: original.bucket, Key: original.key }),
        { abortSignal }
      );
      if (!(response.Body instanceof Readable))
        throw new VariantImageError({ message: 'Object storage returned no readable image' });
      const body = response.Body;
      const cancel = () => {
        body.destroy(new VariantImageError({ message: 'Image read interrupted' }));
      };
      abortSignal.addEventListener('abort', cancel, { once: true });
      try {
        abortSignal.throwIfAborted();
        if (response.ContentLength !== undefined && response.ContentLength > maxImageBytes) {
          throw new VariantImageError({ message: 'Stored image exceeds 50 MiB' });
        }
        let totalBytes = 0;
        const chunks: Buffer[] = [];
        for await (const chunk of body) {
          if (typeof chunk !== 'string' && !(chunk instanceof Uint8Array)) {
            throw new VariantImageError({
              message: 'Object storage returned invalid image bytes',
            });
          }
          const chunkBytes =
            typeof chunk === 'string' ? Buffer.byteLength(chunk) : chunk.byteLength;
          if (chunkBytes > maxImageBytes - totalBytes) {
            throw new VariantImageError({ message: 'Stored image exceeds 50 MiB' });
          }
          totalBytes += chunkBytes;
          chunks.push(Buffer.from(chunk));
        }
        return Buffer.concat(chunks, totalBytes);
      } finally {
        abortSignal.removeEventListener('abort', cancel);
        body.destroy();
      }
    });
    return { original, bytes };
  });

  readonly inspect = Effect.fn('variant-generation.image.inspect')(function* (
    this: StoredVariantImages,
    input: GenerationInput
  ) {
    return yield* this.nativeWork
      .withPermit(
        Effect.gen({ self: this }, function* () {
          const { bytes } = yield* this.readSource(input);
          return yield* inspectImage(bytes);
        })
      )
      .pipe(
        Effect.timeoutOrElse({
          duration: '100 seconds',
          orElse: () =>
            Effect.fail(
              new GenerationUnavailable({
                operation: 'inspect-image',
                cause: new VariantImageError({ message: 'Image inspection exceeded 100 seconds' }),
              })
            ),
        })
      );
  });

  readonly generate = Effect.fn('variant-generation.image.generate')(function* (
    this: StoredVariantImages,
    input: GenerationInput,
    preset: ResolutionPreset
  ): Effect.fn.Return<GeneratedVariant, GenerationUnavailable> {
    return yield* this.nativeWork
      .withPermit(
        Effect.gen({ self: this }, function* () {
          const start = yield* Clock.currentTimeMillis;
          const storage = input.storage;
          const { original, bytes } = yield* this.readSource(input);
          const mimeType = input.mimeType;
          if (mimeType !== 'image/jpeg' && mimeType !== 'image/png' && mimeType !== 'image/webp') {
            return yield* Effect.fail(
              new GenerationUnavailable({
                operation: 'encode-image',
                cause: new VariantImageError({ message: 'Unsupported image format' }),
              })
            ).pipe(
              Effect.tapError((error) =>
                Effect.logError('Variant image format is unsupported', {
                  operation: error.operation,
                  mimeType,
                  cause: error.cause,
                })
              )
            );
          }
          const output = yield* encodeImage(bytes, {
            ...preset,
            mimeType,
            jpegQuality: this.config.jpegQuality,
            pngCompressionLevel: this.config.pngCompressionLevel,
            webpQuality: this.config.webpQuality,
          });
          const location = yield* request('locate-variant', async () =>
            resolveVariantAsset(
              variantAssetReference({
                wallpaperId: input.wallpaperId,
                target: preset,
                format: mimeType,
              }),
              { wallpaperId: input.wallpaperId, mimeType },
              'owner' in storage ? this.config.bucket : original.bucket
            )
          );
          const variant = yield* storeVariant(
            this.client,
            { ...input, storage: original },
            {
              wallpaperId: input.wallpaperId,
              target: { width: preset.width, height: preset.height },
              width: output.width,
              height: output.height,
              aspectRatio: output.width / output.height,
              format: mimeType,
              fileSizeBytes: output.bytes.length,
              storageKey: location.key,
              storageBucket: location.bucket,
              createdAt: new Date(input.timestamp),
            },
            output.bytes
          );
          const end = yield* Clock.currentTimeMillis;
          yield* Metric.update(
            Metric.histogram('variant_generator.single_duration_ms', {
              boundaries: [10, 50, 100, 500, 1000, 5000, 10000, 30000, 60000, 100000],
              attributes: {
                preset_label: preset.label,
                format: mimeType === 'image/jpeg' ? 'jpg' : mimeType.slice(6),
              },
            }),
            end - start
          );
          return variant;
        })
      )
      .pipe(
        Effect.timeoutOrElse({
          duration: '100 seconds',
          orElse: () =>
            Effect.fail(
              new GenerationUnavailable({
                operation: 'generate-image',
                cause: new VariantImageError({
                  message: 'Variant generation exceeded 100 seconds',
                }),
              })
            ).pipe(
              Effect.tapError((error) =>
                Effect.logError('Variant generation timed out', { cause: error.cause })
              )
            ),
        })
      );
  });
}

export function imageLayer(config: ImageConfig): Layer.Layer<VariantImages | ImageHealth> {
  return Layer.effectContext(
    Effect.gen(function* () {
      const client = yield* Effect.acquireRelease(
        Effect.sync(
          () =>
            new S3Client({
              endpoint: config.endpoint,
              region: config.region,
              credentials: {
                accessKeyId: config.accessKeyId,
                secretAccessKey: config.secretAccessKey,
              },
              forcePathStyle: true,
            })
        ),
        (client) => Effect.sync(() => client.destroy())
      );
      const nativeWork = yield* Semaphore.make(1);
      return Context.make(VariantImages, new StoredVariantImages(client, nativeWork, config)).pipe(
        Context.add(ImageHealth, {
          check: () =>
            request('check-image-storage', (abortSignal) =>
              client.send(new HeadBucketCommand({ Bucket: config.bucket }), { abortSignal })
            ).pipe(
              Effect.timeout('5 seconds'),
              Effect.match({ onSuccess: () => true, onFailure: () => false })
            ),
        })
      );
    })
  );
}
