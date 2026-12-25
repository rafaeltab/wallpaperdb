import { Clock, Effect, Layer } from 'effect';
import { type PictureAttachment, PictureAttachments } from '../picture-attachments/index.js';
import { Pictures } from '../pictures/index.js';
import type { AssetPicture, PictureImport, PictureImportCursor } from './contract.js';
import { AssetPictures, PictureImports, PictureImportStore, PictureSource } from './contract.js';

/** With the backoff below, an import survives an outage of about a day. */
const maxAttempts = 36;
const backoffMs = (attempts: number) => Math.min(3_600_000, 1_000 * 2 ** Math.min(attempts, 12));

export const pictureImportsLayer = (policy: { readonly leaseDurationMs: number }) =>
  Layer.effect(
    PictureImports,
    Effect.gen(function* () {
      const store = yield* PictureImportStore;
      const source = yield* PictureSource;
      const assets = yield* AssetPictures;
      const pictures = yield* Pictures;
      const attachments = yield* PictureAttachments;
      let cursor: PictureImportCursor | undefined;

      const reschedule = Effect.fnUntraced(function* (
        job: PictureImport,
        delayMs: number,
        next: { readonly attempts: number; readonly retrying: boolean }
      ) {
        const at = new Date((yield* Clock.currentTimeMillis) + delayMs);
        yield* store.reschedule(job, { at, ...next });
      });
      const retry = (job: PictureImport) =>
        job.attempts + 1 >= maxAttempts
          ? store.end(job)
          : reschedule(job, backoffMs(job.attempts), {
              attempts: job.attempts + 1,
              retrying: true,
            });
      /** Waiting for Asset's answer uses no attempt: its messages have their own retries. */
      const awaitAsset = Effect.fnUntraced(function* (
        job: PictureImport,
        attachment: PictureAttachment
      ) {
        const age = (yield* Clock.currentTimeMillis) - Date.parse(attachment.createdAt);
        yield* reschedule(job, Math.min(60_000, Math.max(1_000, age)), {
          attempts: job.attempts,
          retrying: false,
        });
      });
      const startOver = Effect.fnUntraced(function* (
        job: PictureImport,
        attachment: PictureAttachment
      ) {
        yield* attachments.cancel({ profileId: job.profileId }, attachment.id);
        yield* retry(job);
      });
      const accept = Effect.fnUntraced(function* (
        job: PictureImport,
        attachment: PictureAttachment,
        target: AssetPicture,
        candidateId: string
      ) {
        const answer = yield* assets.accept(target, candidateId);
        yield* answer === 'accepted' ? awaitAsset(job, attachment) : startOver(job, attachment);
      });
      const upload = Effect.fnUntraced(function* (
        job: PictureImport,
        attachment: PictureAttachment,
        target: AssetPicture
      ) {
        const principal = { profileId: job.profileId };
        const downloaded = yield* source.download(job.sourceUrl);
        if (downloaded._tag === 'Rejected') return yield* store.end(job);
        const canonical = yield* pictures.canonicalize(principal, downloaded.bytes);
        if (canonical._tag === 'Rejected') return yield* store.end(job);
        const submitted = yield* assets.submit(target, canonical.picture.bytes);
        if (submitted._tag === 'Refused')
          return yield* submitted.lasting ? store.end(job) : startOver(job, attachment);
        const { candidateId } = submitted;
        const expected = yield* attachments.expectSource(principal, attachment.id, {
          candidateId,
          intentId: target.intentId,
        });
        if (expected.kind !== 'attachment') return yield* retry(job);
        yield* accept(job, attachment, target, candidateId);
      });
      const step = Effect.fn('pictures.import.step')(function* (job: PictureImport) {
        if (job.attempts >= maxAttempts) return yield* store.end(job);
        const begun = yield* attachments.beginImport(job);
        if (begun.kind === 'conflict') return yield* store.end(job);
        const { attachment } = begun;
        if (begun.reserved)
          return yield* reschedule(job, backoffMs(job.attempts), {
            attempts: job.attempts + 1,
            retrying: false,
          });
        const { assetId, sourceIntent } = attachment;
        if (!assetId) return yield* awaitAsset(job, attachment);
        const target = { assetId, profileId: job.profileId, intentId: attachment.id };
        if (sourceIntent) yield* accept(job, attachment, target, sourceIntent.candidateId);
        else yield* upload(job, attachment, target);
      });
      const runDue = (profileId: string) =>
        Effect.gen(function* () {
          const now = new Date(yield* Clock.currentTimeMillis);
          const job = yield* store.claim(profileId, now, policy.leaseDurationMs);
          if (!job) return true;
          const failed = () => retry(job).pipe(Effect.as(false));
          return yield* step(job).pipe(
            Effect.as(true),
            Effect.catchTags({
              PictureImportUnavailable: failed,
              PictureUnavailable: failed,
              AttachmentFailure: failed,
            })
          );
        }).pipe(
          Effect.catchTag('PictureImportUnavailable', (error) =>
            Effect.logError('Picture import failed; will retry', {
              profileId,
              cause: error.cause,
            }).pipe(Effect.as(false))
          )
        );
      return PictureImports.of({
        run: Effect.fn('pictures.import')(function* (isStopping = () => false) {
          const result = { failed: 0 };
          if (isStopping()) return result;
          const due = yield* store.due(new Date(yield* Clock.currentTimeMillis), cursor);
          for (const candidate of due) {
            if (isStopping()) break;
            cursor = candidate;
            if (!(yield* runDue(candidate.profileId))) result.failed++;
          }
          if (due.length < 100 && !isStopping()) cursor = undefined;
          return result;
        }),
      });
    })
  );
