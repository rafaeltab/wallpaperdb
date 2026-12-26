import { Clock, Effect, Layer } from 'effect';
import {
  candidateChanges,
  policyRejection,
  refuse,
  reject,
  result,
  unavailable,
} from './candidate-changes.js';
import { candidateUpload } from './candidate-upload.js';
import { PictureCrop, type PictureCropResult } from './contract/picture-crop.js';
import { TemporaryPictureBytes, TemporaryPictures } from './contract/temporary-pictures.js';
import {
  type Candidate,
  type ConfiguredAnimationLimits,
  MandatoryInspection,
  type PictureCropRegion,
  SourceBytes,
  type SourceFacts,
  type SourcePolicy,
  SourceStore,
  temporaryInputExpiry,
} from './contract.js';
import { maxHdrSourcePixels, resolveHdrCropAnimationLimits } from './hdr-qualification.js';
import { resolvePictureCrop } from './picture-crop.js';
import { animationWithinLimits } from './rendition-motion.js';

/** A temporary picture has any shape within its own byte limit. Its crop must still meet the
 * canonical picture rules, so types without those take none. */
const temporaryPolicy = (policy: SourcePolicy): SourcePolicy | undefined =>
  policy.admission.squareSize === undefined
    ? undefined
    : {
        ...policy,
        admission: {
          sourceModels: policy.admission.sourceModels,
          maxBytes: policy.temporaryInput.maxBytes,
          maxPixels: maxHdrSourcePixels,
          maxAxis: maxHdrSourcePixels,
        },
      };

const sameRegion = (a: PictureCropRegion, b: PictureCropRegion) =>
  a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height;

function reserveCrop(found: Candidate, region: PictureCropRegion, now: number) {
  const { facts, region: prior } = found.temporary ?? {};
  if (!facts || !['awaiting-crop', 'ready', 'accepted'].includes(found.status))
    return reject('candidate-not-ready');
  if (prior && !sameRegion(prior, region)) return reject('candidate-crop-conflict');
  if (found.status !== 'awaiting-crop') return result(found);
  if (temporaryInputExpiry(found) <= now) return refuse(found, 'temporary-input-expired');
  if (!resolvePictureCrop(facts, region)) return reject('invalid-crop');
  found.temporary = { facts, region };
  return result(found);
}

type UsableCrop =
  | { readonly kind: 'usable'; readonly facts: SourceFacts; readonly bytes: Uint8Array }
  | { readonly kind: 'unusable'; readonly reason: string };

function checkCrop(crop: PictureCropResult, policy: SourcePolicy): UsableCrop {
  if (crop.kind === 'output-limit-exceeded')
    return { kind: 'unusable', reason: 'encoded-size-limit' };
  if (crop.kind === 'processing-limit-exceeded')
    return { kind: 'unusable', reason: 'geometry-limit' };
  if (crop.kind !== 'cropped') return { kind: 'unusable', reason: crop.kind };
  const reason = policyRejection(crop.facts, policy);
  return reason
    ? { kind: 'unusable', reason }
    : { kind: 'usable', facts: crop.facts, bytes: crop.bytes };
}

export function temporaryPicturesLayer(configuration: {
  readonly types: Readonly<Record<string, SourcePolicy>>;
  readonly animationLimits?: ConfiguredAnimationLimits;
}) {
  const { types } = configuration;
  const animationLimits = resolveHdrCropAnimationLimits(configuration.animationLimits);
  return Layer.effect(
    TemporaryPictures,
    Effect.gen(function* () {
      const changes = candidateChanges(yield* SourceStore);
      const storage = yield* SourceBytes;
      const pictures = yield* TemporaryPictureBytes;
      const inspection = yield* MandatoryInspection;
      const crops = yield* PictureCrop;
      const upload = candidateUpload({ changes, storage, inspection, types });

      const cropStored = (
        candidateId: string,
        facts: SourceFacts,
        region: PictureCropRegion,
        size: number,
        policy: SourcePolicy
      ) =>
        Effect.scoped(
          Effect.gen(function* () {
            const picture = yield* Effect.acquireRelease(
              pictures.read(candidateId),
              (opened) => opened.close(),
              { interruptible: true }
            );
            return checkCrop(
              yield* crops.crop({
                bytes: picture.bytes,
                facts,
                region,
                size,
                maxOutputBytes: policy.admission.maxBytes,
              }),
              policy
            );
          })
        ).pipe(
          Effect.catchTag('SourceFailure', (failure) =>
            failure.persistent
              ? Effect.succeed<UsableCrop>({ kind: 'unusable', reason: 'invalid-image' })
              : Effect.fail(failure)
          )
        );

      return TemporaryPictures.of({
        upload: Effect.fn('asset.sources.upload-temporary')(
          function* (owner, assetId, id, bytes, context) {
            return yield* upload(
              {
                temporary: true,
                animationLimits,
                admits: temporaryPolicy,
                settle: (found, facts) => {
                  if (
                    facts.model === 'animated-hdr-pq-avif' &&
                    facts.animation &&
                    !animationWithinLimits(facts, animationLimits)
                  )
                    return 'geometry-limit';
                  if (!crops.supports(facts)) return 'unsupported-source-model';
                  found.temporary = { facts };
                  found.status = 'awaiting-crop';
                  return undefined;
                },
              },
              owner,
              assetId,
              id,
              bytes,
              context
            );
          }
        ),
        crop: Effect.fn('asset.sources.crop')(function* (owner, assetId, id, region, context) {
          const now = yield* Clock.currentTimeMillis;
          const reserved = yield* changes.candidate(
            owner,
            assetId,
            id,
            (_state, found) => reserveCrop(found, region, now),
            null,
            context
          );
          if (reserved.kind !== 'candidate' || reserved.candidate.status !== 'awaiting-crop')
            return reserved;
          const facts = reserved.candidate.temporary?.facts;
          const policy = yield* changes.policyOf(assetId, types);
          const size = policy?.admission.squareSize;
          if (!facts || !policy || size === undefined) return unavailable;
          const crop = yield* cropStored(id, facts, region, size, policy);
          if (crop.kind === 'usable') yield* pictures.putCrop(id, crop.bytes, crop.facts.digest);
          return yield* changes.candidate(
            owner,
            assetId,
            id,
            (_state, found) => {
              // The Owner may have cancelled, or a repeated request finished first.
              if (found.status !== 'awaiting-crop') return result(found);
              if (crop.kind === 'unusable') return refuse(found, crop.reason);
              found.facts = crop.facts;
              found.status = 'ready';
              return result(found);
            },
            null,
            context
          );
        }),
      });
    })
  );
}
