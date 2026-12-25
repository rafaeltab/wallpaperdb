import { Context, type Effect, Schema } from 'effect';

export interface StoredAsset {
  readonly storageBucket: string;
  readonly storageKey: string;
}

/** Dimensions after applying source orientation, independent of stored catalog facts. */
export interface ImageGeometry {
  readonly width: number;
  readonly height: number;
  readonly requiresOrientation: boolean;
}

/** Geometry an earlier Inspection of these immutable bytes established, absent until then.
 * It says nothing about whether the bytes can still be read. */
interface InspectedAsset {
  readonly inspectedGeometry?: ImageGeometry | null;
}

export interface Wallpaper extends StoredAsset, InspectedAsset {
  readonly id: string;
  readonly mimeType: string;
  readonly fileSizeBytes: number;
  readonly width: number;
  readonly height: number;
}

export interface Variant extends StoredAsset, InspectedAsset {
  readonly id: string;
  readonly storageKey: string;
  readonly width: number;
  readonly height: number;
}

export interface ResizeOptions {
  readonly width?: number;
  readonly height?: number;
  readonly fit: 'contain' | 'cover' | 'fill';
}

export class DeliveryUnavailable extends Schema.TaggedError<DeliveryUnavailable>()(
  'DeliveryUnavailable',
  { operation: Schema.String, cause: Schema.Defect() }
) {}

export type AssetSource = 'original' | 'variant';

/** One catalog entry and the exact object its geometry was read from. */
export interface InspectionTarget extends StoredAsset {
  readonly source: AssetSource;
  readonly id: string;
}

export interface Catalog {
  findWallpaper(id: string): Effect.Effect<Wallpaper | null, DeliveryUnavailable>;
  findSmallestVariant(
    id: string,
    minWidth: number,
    minHeight: number
  ): Effect.Effect<Variant | null, DeliveryUnavailable>;
  /** Keeps geometry for later lookups of the same entry. Does nothing when the entry is gone or
   * now names another object. */
  rememberGeometry(
    target: InspectionTarget,
    geometry: ImageGeometry
  ): Effect.Effect<void, DeliveryUnavailable>;
  findCurrentPicture(id: string): Effect.Effect<StoredAsset | null, DeliveryUnavailable>;
}

export const Catalog = Context.Service<Catalog>('wallpaperdb.asset.delivery.Catalog');

export interface AssetBody extends AsyncIterable<Uint8Array> {
  close(): void;
}

/** Missing objects return null. Failed reads fail; iterators propagate stream errors and release resources on return. */
export interface AssetReader {
  read(
    asset: StoredAsset,
    context?: { readonly source: AssetSource; readonly fallback?: boolean }
  ): Effect.Effect<AssetBody | null, DeliveryUnavailable>;
}

export const AssetReader = Context.Service<AssetReader>('wallpaperdb.asset.delivery.AssetReader');

export interface PictureAuthority {
  isAvailable(id: string): Effect.Effect<boolean, DeliveryUnavailable>;
}

export const PictureAuthority = Context.Service<PictureAuthority>(
  'wallpaperdb.asset.delivery.PictureAuthority'
);

/** Operation of the `DeliveryUnavailable` a transformed body throws when its source does not have
 * the expected geometry. */
export const geometryMismatch = 'geometry_mismatch';

export interface ImageTransformer {
  /** Consumes and closes the byte source. Native work is bounded and reaped on interruption. */
  inspect(body: AssetBody): Effect.Effect<ImageGeometry, DeliveryUnavailable>;
  /** With `expected`, throws `geometryMismatch` before any output when the source differs from it. */
  resize(
    body: AssetBody,
    options: ResizeOptions & { readonly mimeType: string; readonly expected?: ImageGeometry }
  ): Effect.Effect<AssetBody, DeliveryUnavailable>;
}

export const ImageTransformer = Context.Service<ImageTransformer>(
  'wallpaperdb.asset.delivery.ImageTransformer'
);

export type AssetOutcome =
  | {
      readonly _tag: 'Found';
      readonly body: AssetBody;
      readonly mimeType: string;
      readonly fileSizeBytes?: number;
    }
  | { readonly _tag: 'NotFound' }
  | { readonly _tag: 'Rejected'; readonly reason: string };

export interface AssetDelivery {
  wallpaper(id: string, options?: ResizeOptions): Effect.Effect<AssetOutcome, DeliveryUnavailable>;
  picture(id: string): Effect.Effect<AssetOutcome, DeliveryUnavailable>;
}

export const AssetDelivery = Context.Service<AssetDelivery>(
  'wallpaperdb.asset.delivery.AssetDelivery'
);

export interface DeliveryLimits {
  readonly maxResizeWidth: number;
  readonly maxResizeHeight: number;
  readonly maxOutputPixels: number;
  readonly maxPictureBytes?: number;
}
