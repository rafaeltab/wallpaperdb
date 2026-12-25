import { Context, type Effect, Schema } from 'effect';
import type {
  ProfileOutcome,
  ProfilePrincipal,
  ProfileRejection,
  ProfileUnavailable,
} from '../profile/index.js';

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

export interface StoredPicture {
  readonly id: string;
  readonly profileId: string;
  readonly mimeType: 'image/webp';
  readonly width: number;
  readonly height: number;
  readonly fileSizeBytes: number;
  readonly expiresAt: Date | null;
}

export interface PictureCursor {
  readonly id: string;
  readonly expiresAt: Date | null;
}

/** Candidates are durable before PUT. Upload claims serialize with adoption and
 * deletion, and become adoptable only after completion. Deletion claims mark an
 * unreferenced expired candidate permanently unavailable before external DELETE.
 * No transaction spans an external resource. */
export interface PictureStore {
  createCandidate(
    input: Omit<StoredPicture, 'id'> & { readonly createdAt: Date }
  ): Effect.Effect<StoredPicture, PictureUnavailable>;
  beginUpload(id: string, now: Date): Effect.Effect<boolean, PictureUnavailable>;
  finishUpload(id: string, now: Date): Effect.Effect<boolean, PictureUnavailable>;
  available(id: string): Effect.Effect<boolean, PictureUnavailable>;
  expired(
    now: Date,
    cursor?: PictureCursor
  ): Effect.Effect<readonly StoredPicture[], PictureUnavailable>;
  claimDeletion(id: string, now: Date): Effect.Effect<StoredPicture | null, PictureUnavailable>;
  finishDeletion(id: string): Effect.Effect<boolean, PictureUnavailable>;
}

export const PictureStore = Context.Service<PictureStore>('wallpaperdb.user.pictures.PictureStore');

/** Logical IDs resolve to their persisted object address, independently of current configuration.
 * Object keys are immutable. Writes and deletes are abortable and bounded by
 * ten seconds; failures may be ambiguous and must preserve durable evidence. */
export interface PictureObjects {
  put(assetId: string, bytes: Buffer): Effect.Effect<void, PictureUnavailable>;
  delete(assetId: string): Effect.Effect<void, PictureUnavailable>;
}

export const PictureObjects = Context.Service<PictureObjects>(
  'wallpaperdb.user.pictures.PictureObjects'
);

export interface PicturesPolicy {
  readonly profileEvidenceRetentionDays: number;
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

export type PicturePolicyOutcome =
  | { readonly _tag: 'Policy'; readonly policy: EffectivePicturePolicy }
  | ProfileRejection;

export type CanonicalOutcome =
  | { readonly _tag: 'Processed'; readonly picture: ProcessedPicture }
  | PictureRejection
  | ProfileRejection;

export type StageOutcome =
  | { readonly _tag: 'Staged'; readonly assetId: string }
  | PictureRejection
  | ProfileRejection;

export interface Pictures {
  policy(principal: ProfilePrincipal): Effect.Effect<PicturePolicyOutcome>;
  /** Prepares the picture User accepts for this Profile without storing it. */
  canonicalize(
    principal: ProfilePrincipal,
    bytes: Buffer
  ): Effect.Effect<CanonicalOutcome, PictureUnavailable>;
  stage(
    principal: ProfilePrincipal,
    bytes: Buffer
  ): Effect.Effect<StageOutcome, PictureUnavailable>;
  upload(
    principal: ProfilePrincipal,
    bytes: Buffer,
    expectedVersion: number
  ): Effect.Effect<ProfileOutcome | PictureRejection, PictureUnavailable | ProfileUnavailable>;
  pictureAvailable(id: string): Effect.Effect<boolean, PictureUnavailable>;
  cleanupExpired(
    now: Date,
    isStopping?: () => boolean
  ): Effect.Effect<{ deleted: number; failed: number }, PictureUnavailable>;
}

export const Pictures = Context.Service<Pictures>('wallpaperdb.user.pictures.Pictures');
