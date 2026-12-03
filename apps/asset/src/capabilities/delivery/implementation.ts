import { Effect, Layer, Metric } from 'effect';
import type {
  DeliveryLimits,
  ResizeOptions,
  ImageGeometry,
  Wallpaper,
  Variant,
} from './contract.js';
import {
  AssetReader,
  Catalog,
  DeliveryUnavailable,
  ImageTransformer,
  AssetDelivery,
  PictureAuthority,
} from './contract.js';

function exceedsOutputLimits(
  geometry: ImageGeometry,
  options: ResizeOptions,
  limits: DeliveryLimits
): boolean {
  const width =
    options.width ??
    Math.ceil((geometry.width * (options.height ?? geometry.height)) / geometry.height);
  const height =
    options.height ??
    Math.ceil((geometry.height * (options.width ?? geometry.width)) / geometry.width);
  return (
    width > limits.maxResizeWidth ||
    height > limits.maxResizeHeight ||
    width * height > limits.maxOutputPixels
  );
}

function wouldUpscale(options: ResizeOptions | undefined, geometry: ImageGeometry): boolean {
  return (
    options?.fit !== 'fill' &&
    ((options?.width ?? geometry.width) > geometry.width ||
      (options?.height ?? geometry.height) > geometry.height)
  );
}

function invalidRequestedDimensions(options: ResizeOptions | undefined, limits: DeliveryLimits) {
  const hasBothDimensions = options?.width !== undefined && options?.height !== undefined;
  return Boolean(
    options &&
      [options.width, options.height].some(
        (n, index) =>
          n !== undefined &&
          (!Number.isSafeInteger(n) ||
            n < 1 ||
            (!hasBothDimensions &&
              n > (index === 0 ? limits.maxResizeWidth : limits.maxResizeHeight)))
      )
  );
}

function rejectResizeLimits(
  matchesOriginal: boolean,
  geometry: ImageGeometry | undefined,
  options: ResizeOptions | undefined,
  limits: DeliveryLimits
) {
  if (
    !matchesOriginal &&
    ((options?.width ?? 0) > limits.maxResizeWidth ||
      (options?.height ?? 0) > limits.maxResizeHeight)
  ) {
    return {
      _tag: 'Rejected',
      reason: 'Requested dimensions exceed asset limits',
    } as const;
  }
  if (!matchesOriginal && options && (options.width || options.height)) {
    if (
      geometry
        ? exceedsOutputLimits(geometry, options, limits)
        : options.width !== undefined &&
          options.height !== undefined &&
          options.width * options.height > limits.maxOutputPixels
    ) {
      return { _tag: 'Rejected', reason: 'Requested output exceeds asset limits' } as const;
    }
  }
  return undefined;
}

export const deliveryLayer = (limits: DeliveryLimits) =>
  Layer.effect(
    AssetDelivery,
    Effect.gen(function* () {
      const catalog = yield* Catalog;
      const assets = yield* AssetReader;
      const transformer = yield* ImageTransformer;
      const authority = yield* PictureAuthority;
      function* selectVariant(
        id: string,
        matchesOriginal: boolean,
        geometry: ImageGeometry | undefined,
        options: ResizeOptions | undefined
      ) {
        const upscale = geometry !== undefined && wouldUpscale(options, geometry);
        const resize =
          !matchesOriginal && options && (options.width || options.height) ? options : undefined;
        const variant =
          resize && !upscale && !geometry?.requiresOrientation
            ? yield* catalog.findSmallestVariant(
                id,
                resize.width ?? geometry?.width ?? 1,
                resize.height ?? geometry?.height ?? 1
              )
            : null;
        yield* Metric.update(
          Metric.counter('asset.variant_selection.total', {
            incremental: true,
            attributes: {
              result: !resize
                ? 'no_resize'
                : upscale
                  ? 'upscale_avoided'
                  : variant
                    ? 'hit'
                    : 'miss',
            },
          }),
          1
        );
        if (variant && geometry)
          yield* Metric.update(
            Metric.histogram('asset.variant_selection.efficiency_percent', {
              boundaries: [0, 25, 50, 75, 90, 100],
              attributes: { 'wallpaper.id': id },
            }),
            Number(
              (
                (1 - (variant.width * variant.height) / (geometry.width * geometry.height)) *
                100
              ).toFixed(2)
            )
          );
        return variant;
      }

      function* openRendition(
        id: string,
        wallpaper: Wallpaper,
        variant: Variant | null,
        geometry: ImageGeometry | undefined,
        options: ResizeOptions | undefined,
        resizing: boolean
      ) {
        const source = variant
          ? { ...wallpaper, storageKey: variant.storageKey, storageBucket: variant.storageBucket }
          : wallpaper;
        let rendition = variant ?? wallpaper;
        let renditionGeometry = geometry;
        if (resizing && !geometry && !variant) return { _tag: 'NotFound' } as const;
        let body = yield* assets.read(source, { source: variant ? 'variant' : 'original' });
        if (body && variant && options) {
          renditionGeometry = yield* transformer.inspect(body);
          // Historical variants can advertise nominal bounds. Never admit an
          // inferred output or choose a source using bounds their pixels cannot satisfy.
          const variantTooSmall = wouldUpscale(options, renditionGeometry);
          if (
            (geometry !== undefined &&
              (renditionGeometry.requiresOrientation || variantTooSmall)) ||
            exceedsOutputLimits(renditionGeometry, options, limits)
          ) {
            if (!geometry)
              return {
                _tag: 'Rejected',
                reason: 'Requested output exceeds asset limits',
              } as const;
            body = null;
          } else {
            body = yield* assets.read(source, { source: 'variant' });
          }
        }
        if (!body && variant) {
          if (!geometry) return { _tag: 'NotFound' } as const;
          yield* Metric.update(
            Metric.counter('asset.variant.fallback.total', {
              incremental: true,
              attributes: { 'wallpaper.id': id, 'variant.id': variant.id },
            }),
            1
          );
          body = yield* assets.read(wallpaper, { source: 'original', fallback: true });
          rendition = wallpaper;
          renditionGeometry = geometry;
        }
        if (!body) return { _tag: 'NotFound' } as const;
        return { _tag: 'Opened', body, rendition, renditionGeometry } as const;
      }

      return AssetDelivery.of({
        wallpaper: Effect.fn('asset.get_wallpaper_resized')(function* (
          id: string,
          options?: ResizeOptions
        ) {
          if (invalidRequestedDimensions(options, limits)) {
            return {
              _tag: 'Rejected',
              reason: 'Requested dimensions exceed asset limits',
            } as const;
          }
          const wallpaper = yield* catalog.findWallpaper(id);
          if (!wallpaper) return { _tag: 'NotFound' } as const;
          const resizing =
            options !== undefined && (options.width !== undefined || options.height !== undefined);
          let geometry: ImageGeometry | undefined;
          if (resizing) {
            // Catalog facts retain their historical raw/nominal meaning. Inspect immutable
            // bytes for this request instead of rewriting existing rows or trusting new ingestion.
            const inspection = yield* assets.read(wallpaper, { source: 'original' });
            if (inspection) geometry = yield* transformer.inspect(inspection);
          }
          const matchesOriginal =
            geometry !== undefined &&
            options?.width === geometry.width &&
            options?.height === geometry.height;
          const rejection = rejectResizeLimits(matchesOriginal, geometry, options, limits);
          if (rejection) return rejection;
          const variant = yield* selectVariant(id, matchesOriginal, geometry, options);
          const opened = yield* openRendition(id, wallpaper, variant, geometry, options, resizing);
          if (opened._tag !== 'Opened') return opened;
          const { body, rendition, renditionGeometry } = opened;
          const matchesRendition =
            !(rendition === variant && renditionGeometry?.requiresOrientation) &&
            options?.width === renditionGeometry?.width &&
            options?.height === renditionGeometry?.height;
          if (options && (options.width || options.height) && !matchesRendition) {
            const resized = yield* transformer.resize(body, {
              ...options,
              mimeType: wallpaper.mimeType,
            });
            return { _tag: 'Found', body: resized, mimeType: wallpaper.mimeType } as const;
          }
          return {
            _tag: 'Found',
            body,
            mimeType: wallpaper.mimeType,
            fileSizeBytes: rendition === wallpaper ? wallpaper.fileSizeBytes : undefined,
          } as const;
        }),
        picture: Effect.fn('asset.get_picture')(function* (id: string) {
          const asset = yield* catalog.findCurrentPicture(id);
          if (!asset || !(yield* authority.isAvailable(id))) return { _tag: 'NotFound' } as const;
          const stream = yield* assets.read(asset);
          if (!stream)
            return yield* Effect.fail(
              new DeliveryUnavailable({
                operation: 'read_picture',
                cause: new Error('Authorized picture object is missing'),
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
                  throw new Error('Picture exceeds byte limit');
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
