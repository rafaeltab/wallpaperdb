type Confirmed<Done extends string> = 'in-progress' | Done;

export interface ErasureReceipt {
  readonly completed: boolean;
  readonly wallpapers: Confirmed<'deleted'>;
  /** Null until Wallpaper confirms. It can still rise until the erasure completes. */
  readonly deletedWallpapers: number | null;
  readonly assets: Confirmed<'withdrawn'>;
  readonly identity: Confirmed<'deleted'>;
  /** An ISO time, or null while nobody knows when the last remaining copy is gone. */
  readonly copiesExpireAt: string | null;
}

/** User answers unknown, expired and malformed tokens alike, so they can't be told apart here. */
export type ErasureReading =
  | { readonly kind: 'receipt'; readonly receipt: ErasureReceipt }
  | { readonly kind: 'unavailable' };

const tokenShape = /^[A-Za-z0-9_-]{43}$/;
export const isReceiptToken = (value: unknown): value is string =>
  typeof value === 'string' && tokenShape.test(value);
