import { Data, Effect, Layer, Metric, RcMap } from 'effect';
import type {
  AssetBody,
  AssetSource,
  DeliveryLimits,
  ResizeOptions,
  ImageGeometry,
  InspectionTarget,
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
  transformDeadline,
} from './contract.js';
import * as messages from './messages.js';

class PictureDeliveryError extends Data.TaggedError('PictureDeliveryError')<{
  readonly message: string;
}> {}

class RememberedTransformFailure extends Data.TaggedError('RememberedTransformFailure')<{
  readonly cause: DeliveryUnavailable;
}> {}

/** How one pass over a request learns geometry, and whether it relied on a remembered value. */
interface GeometryUse {
  readonly trustRemembered: boolean;
  usedRemembered: boolean;
}

/** Waits for the first bytes, so a transform that fails at once fails here and not mid-response. */
const awaitFirstChunk = (body: AssetBody) =>
  Effect.tryPromise({
    try: async (signal): Promise<AssetBody> => {
      signal.addEventListener('abort', () => body.close(), { once: true });
      const iterator = body[Symbol.asyncIterator]();
      const first = await iterator.next();
      return {
        close: () => body.close(),
        async *[Symbol.asyncIterator]() {
          try {
            for (let item = first; !item.done; item = await iterator.next()) yield item.value;
          } finally {
            body.close();
          }
        },
      };
    },
    catch: (cause) =>
      cause instanceof DeliveryUnavailable
        ? cause
        : new DeliveryUnavailable({ operation: 'resize', cause }),
  });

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
  if (matchesOriginal) return undefined;
  if (
    (options?.width ?? 0) > limits.maxResizeWidth ||
    (options?.height ?? 0) > limits.maxResizeHeight
  ) {
    return {
      _tag: 'Rejected',
      reason: messages.dimensionsExceedLimits,
    } as const;
  }
  if (
    options &&
    (geometry
      ? exceedsOutputLimits(geometry, options, limits)
      : exceedsExplicitPixelLimit(options, limits))
  ) {
    return { _tag: 'Rejected', reason: messages.outputExceedsLimits } as const;
  }
  return undefined;
}

function exceedsExplicitPixelLimit(options: ResizeOptions, limits: DeliveryLimits): boolean {
  return (
    options.width !== undefined &&
    options.height !== undefined &&
    options.width * options.height > limits.maxOutputPixels
  );
}

function matchesGeometry(options: ResizeOptions | undefined, geometry: ImageGeometry | undefined) {
  return (
    geometry !== undefined &&
    options?.width === geometry.width &&
    options?.height === geometry.height
  );
}

function variantSearchBounds(
  resize: ResizeOptions | undefined,
  upscale: boolean,
  geometry: ImageGeometry | undefined
) {
  if (!resize || upscale || geometry?.requiresOrientation) return undefined;
  return {
    width: resize.width ?? geometry?.width ?? 1,
    height: resize.height ?? geometry?.height ?? 1,
  };
}

function* recordVariantSelection(
  id: string,
  resize: ResizeOptions | undefined,
  upscale: boolean,
  variant: Variant | null,
  geometry: ImageGeometry | undefined
) {
  yield* Metric.update(
    Metric.counter('asset.variant_selection.total', {
      incremental: true,
      attributes: {
        result: !resize ? 'no_resize' : upscale ? 'upscale_avoided' : variant ? 'hit' : 'miss',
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
        ((1 - (variant.width * variant.height) / (geometry.width * geometry.height)) * 100).toFixed(
          2
        )
      )
    );
}

interface OpenedRendition {
  readonly _tag: 'Opened';
  readonly body: AssetBody;
  readonly rendition: Wallpaper | Variant;
  readonly renditionGeometry: ImageGeometry | undefined;
}

export const deliveryLayer = (limits: DeliveryLimits) =>
  Layer.effect(
    AssetDelivery,
    Effect.gen(function* () {
      const catalog = yield* Catalog;
      const assets = yield* AssetReader;
      const transformer = yield* ImageTransformer;
      const authority = yield* PictureAuthority;
      // Requests for an uninspected object share one inspection. An entry lives only while a
      // request waits for it, so failures are not reused and abandoned work stops.
      const inspections = yield* RcMap.make({
        lookup: Effect.fnUntraced(function* (target: InspectionTarget) {
          const body = yield* assets.read(target, { source: target.source });
          if (!body) return undefined;
          const geometry = yield* transformer.inspect(body);
          // Forgetting the result costs a later request another inspection, not this delivery.
          yield* catalog.rememberGeometry(target, geometry).pipe(Effect.ignore);
          return geometry;
        }),
      });
      // Catalog facts retain their historical raw/nominal meaning. Only inspected
      // geometry of the immutable bytes may decide what a request receives.
      const inspectedGeometry = (
        source: AssetSource,
        asset: Wallpaper | Variant,
        use: GeometryUse
      ) => {
        if (use.trustRemembered && asset.inspectedGeometry) {
          use.usedRemembered = true;
          return Effect.succeed(asset.inspectedGeometry);
        }
        return RcMap.get(inspections, {
          source,
          id: asset.id,
          storageBucket: asset.storageBucket,
          storageKey: asset.storageKey,
        }).pipe(Effect.scoped);
      };

      function* selectVariant(
        id: string,
        matchesOriginal: boolean,
        geometry: ImageGeometry | undefined,
        options: ResizeOptions | undefined
      ) {
        const upscale = geometry !== undefined && wouldUpscale(options, geometry);
        const resize = matchesOriginal ? undefined : options;
        const bounds = variantSearchBounds(resize, upscale, geometry);
        const variant = bounds
          ? yield* catalog.findSmallestVariant(id, bounds.width, bounds.height)
          : null;
        yield* recordVariantSelection(id, resize, upscale, variant, geometry);
        return variant;
      }

      function* openVariant(
        variant: Variant,
        geometry: ImageGeometry | undefined,
        options: ResizeOptions | undefined,
        use: GeometryUse
      ) {
        let renditionGeometry = geometry;
        if (options) {
          renditionGeometry = yield* inspectedGeometry('variant', variant, use);
          if (!renditionGeometry) return undefined;
          // Historical variants can advertise nominal bounds. Use their
          // inspected dimensions to decide whether they can serve the request.
          const variantTooSmall = wouldUpscale(options, renditionGeometry);
          if (
            (geometry !== undefined &&
              (renditionGeometry.requiresOrientation || variantTooSmall)) ||
            exceedsOutputLimits(renditionGeometry, options, limits)
          ) {
            if (!geometry)
              return {
                _tag: 'Rejected',
                reason: messages.outputExceedsLimits,
              } as const;
            return undefined;
          }
        }
        const body = yield* assets.read(variant, { source: 'variant' });
        if (!body) return undefined;
        return { _tag: 'Opened', body, rendition: variant, renditionGeometry } as const;
      }

      function* openOriginal(
        wallpaper: Wallpaper,
        geometry: ImageGeometry | undefined,
        fallback: boolean
      ) {
        const body = yield* assets.read(
          wallpaper,
          fallback ? { source: 'original', fallback: true } : { source: 'original' }
        );
        if (!body) return { _tag: 'NotFound' } as const;
        return { _tag: 'Opened', body, rendition: wallpaper, renditionGeometry: geometry } as const;
      }

      function* openRendition(
        id: string,
        wallpaper: Wallpaper,
        variant: Variant | null,
        geometry: ImageGeometry | undefined,
        options: ResizeOptions | undefined,
        use: GeometryUse
      ) {
        if (!variant) {
          if (options && !geometry) return { _tag: 'NotFound' } as const;
          return yield* openOriginal(wallpaper, geometry, false);
        }
        const opened = yield* openVariant(variant, geometry, options, use);
        if (opened) return opened;
        if (!geometry) return { _tag: 'NotFound' } as const;
        yield* Metric.update(
          Metric.counter('asset.variant.fallback.total', {
            incremental: true,
            attributes: { 'wallpaper.id': id, 'variant.id': variant.id },
          }),
          1
        );
        return yield* openOriginal(wallpaper, geometry, true);
      }

      function* serveRendition(
        opened: OpenedRendition,
        wallpaper: Wallpaper,
        variant: Variant | null,
        options: ResizeOptions | undefined,
        use: GeometryUse
      ) {
        const { body, rendition, renditionGeometry } = opened;
        const matchesRendition =
          !(rendition === variant && renditionGeometry?.requiresOrientation) &&
          matchesGeometry(options, renditionGeometry);
        if (options && !matchesRendition) {
          const resize = transformer.resize(body, {
            ...options,
            mimeType: wallpaper.mimeType,
            ...(use.usedRemembered ? { expected: renditionGeometry } : {}),
          });
          const resized = yield* use.usedRemembered
            ? resize.pipe(
                Effect.flatMap((output) =>
                  awaitFirstChunk(output).pipe(
                    // Running out of time says nothing about the geometry; a retry only adds load.
                    Effect.mapError((cause) =>
                      cause.operation === transformDeadline
                        ? cause
                        : new RememberedTransformFailure({ cause })
                    )
                  )
                )
              )
            : resize;
          return { _tag: 'Found', body: resized, mimeType: wallpaper.mimeType } as const;
        }
        return {
          _tag: 'Found',
          body,
          mimeType: wallpaper.mimeType,
          fileSizeBytes: rendition === wallpaper ? wallpaper.fileSizeBytes : undefined,
        } as const;
      }

      function* deliver(
        wallpaper: Wallpaper,
        options: ResizeOptions | undefined,
        use: GeometryUse
      ) {
        const geometry = options && (yield* inspectedGeometry('original', wallpaper, use));
        const matchesOriginal = matchesGeometry(options, geometry);
        const rejection = rejectResizeLimits(matchesOriginal, geometry, options, limits);
        if (rejection) return rejection;
        const variant = yield* selectVariant(wallpaper.id, matchesOriginal, geometry, options);
        const opened = yield* openRendition(
          wallpaper.id,
          wallpaper,
          variant,
          geometry,
          options,
          use
        );
        if (opened._tag !== 'Opened') return opened;
        return yield* serveRendition(opened, wallpaper, variant, options, use);
      }

      return AssetDelivery.of({
        wallpaper: Effect.fn('asset.get_wallpaper_resized')(function* (
          id: string,
          options?: ResizeOptions
        ) {
          if (invalidRequestedDimensions(options, limits)) {
            return {
              _tag: 'Rejected',
              reason: messages.dimensionsExceedLimits,
            } as const;
          }
          const wallpaper = yield* catalog.findWallpaper(id);
          if (!wallpaper) return { _tag: 'NotFound' } as const;
          const resize =
            options && (options.width !== undefined || options.height !== undefined)
              ? options
              : undefined;
          const use: GeometryUse = { trustRemembered: true, usedRemembered: false };
          const outcome = yield* Effect.gen(() => deliver(wallpaper, resize, use)).pipe(
            Effect.catchTag('RememberedTransformFailure', () => Effect.succeed(undefined))
          );
          if (outcome && (outcome._tag === 'Found' || !use.usedRemembered)) return outcome;
          // Remembered geometry may be wrong or outlive the original's bytes. Only the bytes may
          // refuse a request, and inspecting them again replaces a wrong value.
          const fromBytes: GeometryUse = { trustRemembered: false, usedRemembered: false };
          return yield* Effect.gen(() => deliver(wallpaper, resize, fromBytes)).pipe(
            Effect.catchTag('RememberedTransformFailure', ({ cause }) => Effect.fail(cause))
          );
        }),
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
