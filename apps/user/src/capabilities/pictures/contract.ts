import { Context, type Effect, Schema } from 'effect';
import type { ProfilePrincipal, ProfileRejection } from '../profile/index.js';

export class PictureUnavailable extends Schema.TaggedError<PictureUnavailable>()(
  'PictureUnavailable',
  { operation: Schema.String, cause: Schema.Defect() }
) {}

export interface PictureLimits {
  readonly maxBytes: number;
  readonly maxPixels: number;
  readonly maxDecodedBytes: number;
}

export interface ProcessedPicture {
  readonly bytes: Buffer;
  readonly mimeType: 'image/webp';
  readonly width: number;
  readonly height: number;
}

export interface PictureRejection {
  readonly _tag: 'Rejected';
  readonly reason: 'invalid-picture' | 'picture-too-large';
  readonly message: string;
}

/** Fully decodes bounded accepted sources before returning canonical sRGB SDR output.
 * Applies orientation, preserves alpha, removes source metadata and stops native work
 * on interruption. Safe canonical WebP retains its exact bytes; all other sources
 * are normalized according to the effective policy or rejected. */
export interface PictureCodec {
  process(
    bytes: Buffer,
    policy: EffectivePicturePolicy
  ): Effect.Effect<
    { readonly _tag: 'Processed'; readonly picture: ProcessedPicture } | PictureRejection,
    PictureUnavailable
  >;
}

export const PictureCodec = Context.Service<PictureCodec>('wallpaperdb.user.pictures.PictureCodec');

export interface PicturesPolicy {
  readonly profilePictureMaxBytes: number;
}

export interface EffectivePicturePolicy {
  readonly output: {
    readonly width: number;
    readonly height: number;
    readonly mimeType: 'image/webp';
    readonly colorSpace: 'srgb';
  };
  readonly maxOutputBytes: number;
  readonly acceptedSourceFormats: readonly (
    | 'image/jpeg'
    | 'image/png'
    | 'image/webp'
    | 'image/gif'
  )[];
  readonly animation: { readonly available: boolean };
  readonly encoding: { readonly staticQuality: number; readonly animationQuality: number };
}

export type CanonicalOutcome =
  | { readonly _tag: 'Processed'; readonly picture: ProcessedPicture }
  | PictureRejection
  | ProfileRejection;

export interface Pictures {
  /** Prepares the picture User accepts for this Profile without storing it. */
  canonicalize(
    principal: ProfilePrincipal,
    bytes: Buffer
  ): Effect.Effect<CanonicalOutcome, PictureUnavailable>;
}

export const Pictures = Context.Service<Pictures>('wallpaperdb.user.pictures.Pictures');
