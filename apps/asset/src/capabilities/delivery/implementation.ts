import { Data, Effect, Layer } from 'effect';
import type { DeliveryLimits } from './contract.js';
import {
  AssetDelivery,
  AssetReader,
  Catalog,
  DeliveryUnavailable,
  PictureAuthority,
} from './contract.js';

class PictureDeliveryError extends Data.TaggedError('PictureDeliveryError')<{
  readonly message: string;
}> {}

export const deliveryLayer = (limits: DeliveryLimits = {}) =>
  Layer.effect(
    AssetDelivery,
    Effect.gen(function* () {
      const catalog = yield* Catalog;
      const assets = yield* AssetReader;
      const authority = yield* PictureAuthority;

      return AssetDelivery.of({
        picture: Effect.fn('asset.get_picture')(function* (id: string) {
          const asset = yield* catalog.findCurrentPicture(id);
          if (!asset || !(yield* authority.isAvailable(id))) return { _tag: 'NotFound' } as const;
          const stream = yield* assets.read(asset);
          if (!stream)
            return yield* Effect.fail(
              new DeliveryUnavailable({
                operation: 'read_picture',
                cause: new PictureDeliveryError({
                  message: 'Authorized picture object is missing',
                }),
              })
            );
          const bytes = yield* Effect.tryPromise({
            try: async (signal) => {
              signal.addEventListener('abort', () => stream.close(), { once: true });
              const chunks: Uint8Array[] = [];
              let length = 0;
              for await (const chunk of stream) {
                length += chunk.byteLength;
                if (length > (limits.maxPictureBytes ?? 10 * 1024 * 1024))
                  throw new PictureDeliveryError({ message: 'Picture exceeds byte limit' });
                chunks.push(chunk);
              }
              const result = new Uint8Array(length);
              let offset = 0;
              for (const chunk of chunks) {
                result.set(chunk, offset);
                offset += chunk.byteLength;
              }
              return result;
            },
            catch: (cause) => new DeliveryUnavailable({ operation: 'read_picture', cause }),
          });
          return {
            _tag: 'Found',
            body: Object.assign(
              (async function* () {
                yield bytes;
              })(),
              { close() {} }
            ),
            mimeType: 'image/webp',
            fileSizeBytes: bytes.byteLength,
          } as const;
        }),
      });
    })
  );
