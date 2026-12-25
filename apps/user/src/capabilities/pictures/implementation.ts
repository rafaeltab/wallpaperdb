import { Clock, Effect, Layer, Semaphore } from 'effect';
import { type ProfilePrincipal, Profiles } from '../profile/index.js';
import type {
  PictureCursor,
  EffectivePicturePolicy,
  PicturePolicyOutcome,
  PicturesPolicy,
  StoredPicture,
} from './contract.js';
import { PictureCodec, PictureObjects, PictureStore, Pictures } from './contract.js';
import * as messages from './messages.js';

export const picturesLayer = (policy: PicturesPolicy) =>
  Layer.effect(
    Pictures,
    Effect.gen(function* () {
      const store = yield* PictureStore;
      const codec = yield* PictureCodec;
      const objects = yield* PictureObjects;
      const profiles = yield* Profiles;
      const retention = yield* Semaphore.make(1);
      let cursor: PictureCursor | undefined;
      const effectivePolicy = (_principal: ProfilePrincipal): EffectivePicturePolicy => ({
        output: { width: 512, height: 512, mimeType: 'image/webp', colorSpace: 'srgb' },
        maxOutputBytes: policy.profilePictureMaxBytes,
        acceptedSourceFormats: ['image/jpeg', 'image/png', 'image/webp', 'image/gif'],
        animation: { available: true },
        encoding: { staticQuality: 85, animationQuality: 85 },
      });
      const canonicalize = Effect.fn('pictures.canonicalize')(function* (
        principal: ProfilePrincipal,
        bytes: Buffer
      ) {
        if (!principal.profileId)
          return {
            _tag: 'Rejected',
            reason: 'unauthorized',
            message: messages.authenticationRequired,
          } as const;
        const resolved = effectivePolicy(principal);
        const decoded = yield* codec.process(bytes, resolved);
        if (decoded._tag === 'Rejected') return decoded;
        if (decoded.picture.bytes.length > resolved.maxOutputBytes)
          return {
            _tag: 'Rejected',
            reason: 'picture-too-large',
            message: messages.pictureTooLarge,
          } as const;
        return decoded;
      });
      const stage = Effect.fn('pictures.stage')(function* (
        principal: ProfilePrincipal,
        bytes: Buffer
      ) {
        const canonical = yield* canonicalize(principal, bytes);
        if (canonical._tag === 'Rejected') return canonical;
        const { picture } = canonical;
        const now = new Date(yield* Clock.currentTimeMillis);
        const asset = yield* store.createCandidate({
          profileId: principal.profileId,
          mimeType: picture.mimeType,
          width: picture.width,
          height: picture.height,
          fileSizeBytes: picture.bytes.length,
          createdAt: now,
          expiresAt: new Date(now.getTime() + policy.profileEvidenceRetentionDays * 86_400_000),
        });
        const id = asset.id;
        if (!(yield* store.beginUpload(id, now)))
          return {
            _tag: 'Rejected',
            reason: 'picture-unavailable',
            message: messages.stagedPictureExpired,
          } as const;
        yield* objects.put(id, picture.bytes);
        const finishedAt = new Date(yield* Clock.currentTimeMillis);
        if (!(yield* store.finishUpload(id, finishedAt)))
          return {
            _tag: 'Rejected',
            reason: 'picture-unavailable',
            message: messages.uploadLeaseExpired,
          } as const;
        return { _tag: 'Staged', assetId: id } as const;
      });
      const deleteExpired = (candidate: StoredPicture, now: Date) =>
        Effect.gen(function* () {
          const asset = yield* store.claimDeletion(candidate.id, now);
          if (!asset) return false;
          yield* objects.delete(asset.id);
          return yield* store.finishDeletion(asset.id);
        });
      return Pictures.of({
        policy: (principal) =>
          Effect.succeed<PicturePolicyOutcome>(
            principal.profileId
              ? {
                  _tag: 'Policy',
                  policy: effectivePolicy(principal),
                }
              : {
                  _tag: 'Rejected',
                  reason: 'unauthorized',
                  message: messages.authenticationRequired,
                }
          ).pipe(Effect.withSpan('pictures.policy')),
        canonicalize,
        stage,
        upload: Effect.fn('pictures.upload')(function* (principal, bytes, expectedVersion) {
          const candidate = yield* stage(principal, bytes);
          if (candidate._tag === 'Rejected') return candidate;
          return yield* profiles.adoptPicture(principal, candidate.assetId, expectedVersion);
        }),
        pictureAvailable: (id) => store.available(id),
        cleanupExpired: (now, isStopping = () => false) =>
          retention.withPermit(
            Effect.gen(function* () {
              const result = { deleted: 0, failed: 0 };
              if (isStopping()) return result;
              const candidates = yield* store.expired(now, cursor);
              for (const candidate of candidates) {
                if (isStopping()) break;
                cursor = candidate;
                const deleted = yield* deleteExpired(candidate, now).pipe(
                  Effect.catchTag('PictureUnavailable', (error) =>
                    Effect.gen(function* () {
                      result.failed++;
                      yield* Effect.logError('Profile picture cleanup failed; will retry', {
                        category: 'profile-picture-retention',
                        assetId: candidate.id,
                        cause: error.cause,
                      });
                      return false;
                    })
                  )
                );
                if (deleted) result.deleted++;
              }
              if (candidates.length < 100 && !isStopping()) cursor = undefined;
              return result;
            }).pipe(Effect.withSpan('pictures.cleanup-expired'))
          ),
      });
    })
  );
