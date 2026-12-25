import { recordCounter, recordHistogram } from '@wallpaperdb/telemetry';
import { GetObjectCommand, HeadBucketCommand, S3Client } from '@aws-sdk/client-s3';
import { Readable } from 'node:stream';
import { Context, Data, Effect, Layer } from 'effect';
import {
  type AssetBody,
  AssetReader,
  DeliveryUnavailable,
  PictureAuthority,
} from '../../capabilities/delivery/index.js';

class AssetDeliveryAdapterError extends Data.TaggedError('AssetDeliveryAdapterError')<{
  readonly message: string;
  readonly cause?: unknown;
}> {}

function byteStream(stream: Readable): AssetBody {
  return {
    close: () => {
      stream.destroy();
    },
    [Symbol.asyncIterator]() {
      const iterator = stream[Symbol.asyncIterator]();
      return {
        async next() {
          const item = await iterator.next();
          if (item.done) return { done: true, value: undefined };
          if (!(item.value instanceof Uint8Array)) {
            stream.destroy();
            throw new AssetDeliveryAdapterError({ message: 'Invalid byte stream' });
          }
          return { done: false, value: item.value };
        },
        async return() {
          stream.destroy();
          return { done: true, value: undefined };
        },
      };
    },
  };
}

export const pictureAuthorityLayer = (config: {
  origin?: string;
  token?: string;
  timeoutMs?: number;
}) =>
  Layer.succeed(
    PictureAuthority,
    PictureAuthority.of({
      isAvailable: (id) =>
        Effect.tryPromise({
          try: async (signal) => {
            if (!config.origin || !config.token)
              throw new AssetDeliveryAdapterError({
                message: 'Picture authority is not configured',
              });
            const response = await fetch(
              `${config.origin.replace(/\/+$/, '')}/internal/profile-pictures/${encodeURIComponent(id)}/availability`,
              {
                headers: { Authorization: `Bearer ${config.token}`, 'Cache-Control': 'no-store' },
                redirect: 'error',
                signal: AbortSignal.any([signal, AbortSignal.timeout(config.timeoutMs ?? 3000)]),
              }
            );
            await response.body?.cancel();
            if (response.status === 404) return false;
            if (response.status !== 204)
              throw new AssetDeliveryAdapterError({
                message: 'Picture availability could not be verified',
              });
            return true;
          },
          catch: (cause) => new DeliveryUnavailable({ operation: 'picture_authority', cause }),
        }).pipe(
          Effect.tapError((error) =>
            Effect.logError('Profile picture authority failed', { cause: error.cause })
          ),
          Effect.withSpan('asset.picture_authority', { attributes: { 'picture.id': id } })
        ),
    })
  );

export interface AssetHealth {
  check(): Effect.Effect<void, DeliveryUnavailable>;
}
export const AssetHealth = Context.Service<AssetHealth>('wallpaperdb.asset.assets.AssetHealth');
export interface S3AssetsConfig {
  endpoint?: string;
  region: string;
  accessKeyId: string;
  secretAccessKey: string;
  bucket: string;
  readTimeoutMs?: number;
  maxConcurrentReads?: number;
}
export const s3AssetsLayer = (config: S3AssetsConfig) =>
  Layer.effectContext(
    Effect.gen(function* () {
      const streams = new Set<Readable>();
      const requests = new Set<AbortController>();
      const client = yield* Effect.acquireRelease(
        Effect.sync(
          () =>
            new S3Client({
              endpoint: config.endpoint,
              region: config.region,
              forcePathStyle: true,
              credentials: {
                accessKeyId: config.accessKeyId,
                secretAccessKey: config.secretAccessKey,
              },
              maxAttempts: 2,
            })
        ),
        (client) =>
          Effect.sync(() => {
            for (const controller of requests) controller.abort();
            for (const stream of streams) stream.destroy();
            client.destroy();
          })
      );
      const reader: AssetReader = {
        read: (asset) =>
          Effect.suspend(() => {
            if (requests.size >= (config.maxConcurrentReads ?? 128))
              return Effect.fail(
                new DeliveryUnavailable({
                  operation: 'storage_capacity',
                  cause: new AssetDeliveryAdapterError({
                    message: 'Storage read capacity exhausted',
                  }),
                })
              );
            const controller = new AbortController();
            requests.add(controller);
            const start = Date.now();
            const attributes = { 'operation.name': 'get_object' };
            return Effect.tryPromise({
              try: async (signal) => {
                let body: Readable | undefined;
                const abort = () => {
                  controller.abort();
                  body?.destroy(
                    new AssetDeliveryAdapterError({ message: 'Storage read interrupted' })
                  );
                };
                signal.addEventListener('abort', abort, { once: true });
                const deadline = setTimeout(abort, config.readTimeoutMs ?? 30000);
                deadline.unref();
                const release = () => {
                  clearTimeout(deadline);
                  signal.removeEventListener('abort', abort);
                  requests.delete(controller);
                  if (body) streams.delete(body);
                };
                try {
                  signal.throwIfAborted();
                  const response = await client.send(
                    new GetObjectCommand({ Bucket: asset.storageBucket, Key: asset.storageKey }),
                    { abortSignal: controller.signal }
                  );
                  if (!(response.Body instanceof Readable))
                    throw new AssetDeliveryAdapterError({
                      message: 'Storage returned no readable body',
                    });
                  body = response.Body;
                  if (controller.signal.aborted) {
                    body.destroy();
                    throw new AssetDeliveryAdapterError({ message: 'Storage read interrupted' });
                  }
                  streams.add(body);
                  body.once('close', () => {
                    // SDK checksum streams do not destroy their source when closed early.
                    // Abort the HTTP request as well, or its socket stays occupied.
                    if (!body?.readableEnded) controller.abort();
                    release();
                  });
                  body.on('error', () => {});
                  recordCounter('asset.s3.operations.total', 1, {
                    ...attributes,
                    'operation.success': 'true',
                  });
                  recordHistogram('asset.s3.get_duration_ms', Date.now() - start, attributes);
                  return byteStream(body);
                } catch (cause) {
                  release();
                  recordCounter('asset.s3.operations.total', 1, {
                    ...attributes,
                    'operation.success': 'false',
                    'error.type': cause instanceof Error ? cause.name : 'UnknownError',
                  });
                  if (cause instanceof Error && cause.name === 'NoSuchKey') return null;
                  throw cause;
                }
              },
              catch: (cause) => new DeliveryUnavailable({ operation: 'read_asset', cause }),
            });
          }).pipe(
            Effect.tapError((error) =>
              Effect.logError('Asset asset read failed', {
                operation: error.operation,
                cause: error.cause,
              })
            ),
            Effect.withSpan('asset.s3.get_object', {
              attributes: {
                'storage.bucket': asset.storageBucket,
                'storage.key': asset.storageKey,
              },
            })
          ),
      };
      const health: AssetHealth = {
        check: () =>
          Effect.tryPromise({
            try: (signal) =>
              client.send(new HeadBucketCommand({ Bucket: config.bucket }), {
                abortSignal: AbortSignal.any([
                  signal,
                  AbortSignal.timeout(config.readTimeoutMs ?? 30000),
                ]),
              }),
            catch: (cause) => new DeliveryUnavailable({ operation: 'storage_health', cause }),
          }).pipe(Effect.asVoid),
      };
      return Context.make(AssetReader, reader).pipe(Context.add(AssetHealth, health));
    })
  );
