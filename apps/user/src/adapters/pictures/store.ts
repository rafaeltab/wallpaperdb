import { and, eq, gt, inArray, lte, sql } from 'drizzle-orm';
import { Effect, Layer } from 'effect';
import { ulid } from 'ulid';
import { profilePictureAssets, profiles } from '../../db/schema.js';
import {
  PictureStore,
  PictureUnavailable,
  type StoredPicture,
} from '../../capabilities/pictures/index.js';
import { Database, databaseDiagnostic } from '../database/index.js';

const logicalPicture = (asset: StoredPicture): StoredPicture => ({
  id: asset.id,
  profileId: asset.profileId,
  mimeType: asset.mimeType,
  width: asset.width,
  height: asset.height,
  fileSizeBytes: asset.fileSizeBytes,
  expiresAt: asset.expiresAt,
});

export const pictureStoreLayer = (config: { readonly bucket: string }) =>
  Layer.effect(
    PictureStore,
    Effect.gen(function* () {
      const database = yield* Database;
      // The generic stays attached to the callback so each operation preserves its result type.
      const query = <A>(
        operation: string,
        run: (db: Parameters<Parameters<Database['run']>[0]>[0]) => Promise<A>
      ) =>
        Effect.tryPromise({
          try: (signal) => database.run(run, signal),
          catch: (cause) => new PictureUnavailable({ operation, cause: databaseDiagnostic(cause) }),
        }).pipe(
          Effect.tapError((error) =>
            Effect.logError('Picture persistence failed', { operation, cause: error.cause })
          ),
          Effect.withSpan(`pictures.persistence.${operation}`)
        );
      return PictureStore.of({
        createCandidate: (input) =>
          query('create-candidate', async (db) => {
            const id = `pic_${ulid()}`;
            const asset = {
              ...input,
              id,
              storageBucket: config.bucket,
              storageKey: `${input.profileId}/${id}.webp`,
            };
            await db.insert(profilePictureAssets).values({ ...asset, state: 'uploading' });
            return logicalPicture(asset);
          }),
        beginUpload: (id, now) =>
          query('begin-upload', (db) =>
            db.transaction(async (tx) => {
              const candidate = await tx.query.profilePictureAssets.findFirst({
                where: eq(profilePictureAssets.id, id),
              });
              if (!candidate) return false;
              const [profile] = await tx
                .select()
                .from(profiles)
                .where(eq(profiles.id, candidate.profileId))
                .for('update');
              if (!profile) return false;
              const [asset] = await tx
                .select()
                .from(profilePictureAssets)
                .where(eq(profilePictureAssets.id, id))
                .for('update');
              // Recheck the current clock after lock acquisition; a queued candidate can expire.
              const startedAt = new Date(Math.max(now.getTime(), Date.now()));
              if (
                asset?.state !== 'uploading' ||
                asset.uploadLeaseUntil ||
                !asset.expiresAt ||
                asset.expiresAt <= startedAt
              )
                return false;
              await tx
                .update(profilePictureAssets)
                .set({ uploadLeaseUntil: new Date(startedAt.getTime() + 60_000) })
                .where(eq(profilePictureAssets.id, id));
              return true;
            })
          ),
        finishUpload: (id, now) =>
          query('finish-upload', async (db) => {
            const rows = await db
              .update(profilePictureAssets)
              .set({ state: 'staged', uploadLeaseUntil: null })
              .where(
                and(
                  eq(profilePictureAssets.id, id),
                  eq(profilePictureAssets.state, 'uploading'),
                  gt(profilePictureAssets.uploadLeaseUntil, now)
                )
              )
              .returning({ id: profilePictureAssets.id });
            return rows.length === 1;
          }),
        available: (id) =>
          query('check-availability', async (db) => {
            const rows = await db
              .select({ id: profilePictureAssets.id })
              .from(profilePictureAssets)
              .innerJoin(
                profiles,
                and(
                  eq(profiles.id, profilePictureAssets.profileId),
                  eq(profiles.pictureAssetId, profilePictureAssets.id)
                )
              )
              .where(and(eq(profilePictureAssets.id, id), eq(profilePictureAssets.state, 'active')))
              .limit(1);
            return rows.length === 1;
          }),
        expired: (now, cursor) =>
          query('scan-expired', async (db) =>
            (
              await db
                .select()
                .from(profilePictureAssets)
                .where(
                  and(
                    inArray(profilePictureAssets.state, [
                      'uploading',
                      'staged',
                      'retired',
                      'deleting',
                    ]),
                    lte(profilePictureAssets.expiresAt, now),
                    cursor?.expiresAt
                      ? sql`(${profilePictureAssets.expiresAt}, ${profilePictureAssets.id}) > (${cursor.expiresAt.toISOString()}, ${cursor.id})`
                      : undefined
                  )
                )
                .orderBy(profilePictureAssets.expiresAt, profilePictureAssets.id)
                .limit(100)
            ).map(logicalPicture)
          ),
        claimDeletion: (id, now) =>
          query<StoredPicture | null>('claim-deletion', (db) =>
            db.transaction(async (tx) => {
              const candidate = await tx.query.profilePictureAssets.findFirst({
                where: eq(profilePictureAssets.id, id),
              });
              if (!candidate) return null;
              const [profile] = await tx
                .select()
                .from(profiles)
                .where(eq(profiles.id, candidate.profileId))
                .for('update', { skipLocked: true });
              if (!profile || profile.pictureAssetId === id) return null;
              const [asset] = await tx
                .select()
                .from(profilePictureAssets)
                .where(eq(profilePictureAssets.id, id))
                .for('update', { skipLocked: true });
              if (!asset || asset.state === 'active' || !asset.expiresAt || asset.expiresAt > now)
                return null;
              // Sweep cutoff may be synthetic or in the future. Active PUT leases always
              // use wall time, independently of the requested retention cutoff.
              if (asset.uploadLeaseUntil && asset.uploadLeaseUntil.getTime() > Date.now())
                return null;
              await tx
                .update(profilePictureAssets)
                .set({ state: 'deleting', uploadLeaseUntil: null })
                .where(eq(profilePictureAssets.id, id));
              return logicalPicture(asset);
            })
          ),
        finishDeletion: (id) =>
          query('finish-deletion', async (db) => {
            const rows = await db
              .delete(profilePictureAssets)
              .where(
                and(eq(profilePictureAssets.id, id), eq(profilePictureAssets.state, 'deleting'))
              )
              .returning({ id: profilePictureAssets.id });
            return rows.length === 1;
          }),
      });
    })
  );
