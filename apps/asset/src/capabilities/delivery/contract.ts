import { Context, type Effect, Schema } from 'effect';

export interface StoredAsset {
  readonly storageBucket: string;
  readonly storageKey: string;
}

export class DeliveryUnavailable extends Schema.TaggedError<DeliveryUnavailable>()(
  'DeliveryUnavailable',
  { operation: Schema.String, cause: Schema.Defect() }
) {}

export interface Catalog {
  findCurrentPicture(id: string): Effect.Effect<StoredAsset | null, DeliveryUnavailable>;
}

export const Catalog = Context.Service<Catalog>('wallpaperdb.asset.delivery.Catalog');

export interface AssetBody extends AsyncIterable<Uint8Array> {
  close(): void;
}

/** Missing objects return null. Failed reads fail; iterators propagate stream errors and release resources on return. */
export interface AssetReader {
  read(asset: StoredAsset): Effect.Effect<AssetBody | null, DeliveryUnavailable>;
}

export const AssetReader = Context.Service<AssetReader>('wallpaperdb.asset.delivery.AssetReader');

export interface PictureAuthority {
  isAvailable(id: string): Effect.Effect<boolean, DeliveryUnavailable>;
}

export const PictureAuthority = Context.Service<PictureAuthority>(
  'wallpaperdb.asset.delivery.PictureAuthority'
);

export type AssetOutcome =
  | {
      readonly _tag: 'Found';
      readonly body: AssetBody;
      readonly mimeType: string;
      readonly fileSizeBytes?: number;
    }
  | { readonly _tag: 'NotFound' };

export interface AssetDelivery {
  picture(id: string): Effect.Effect<AssetOutcome, DeliveryUnavailable>;
}

export const AssetDelivery = Context.Service<AssetDelivery>(
  'wallpaperdb.asset.delivery.AssetDelivery'
);

export interface DeliveryLimits {
  readonly maxPictureBytes?: number;
}
