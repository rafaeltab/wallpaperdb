import { and, eq, gt, inArray, isNull, isNotNull, lte, ne, or, sql } from 'drizzle-orm';
import { Effect, Layer } from 'effect';
import {
  attachmentOutbox,
  deletedWallpapers,
  handleClaims,
  outboxEvents,
  pictureAssetCapabilities,
  profileErasures,
  wallpaperOwnership,
} from '../../db/schema.js';
import { MaintenanceFailure, MaintenanceStore } from '../../capabilities/maintenance/index.js';
import {
  Database,
  databaseDiagnostic,
  isProfileErased,
  lockProfileIdentity,
  type DatabaseTransaction,
} from '../database/index.js';

const published = ['profile.created', 'profile.updated', 'profile.deleted'];

const expired = (cutoff: Date) =>
  and(
    inArray(outboxEvents.subject, ['profile.created', 'profile.updated']),
    isNotNull(outboxEvents.publishedAt),
    lte(outboxEvents.createdAt, cutoff)
  );

/** Taken after the Profile identity, so that a publication and a deletion that arrive together see
 * each other. */
async function lockWallpaper(tx: DatabaseTransaction, wallpaperId: string) {
  await tx.execute(
    sql`SELECT pg_advisory_xact_lock(hashtextextended(${`user.wallpaper:${wallpaperId}`}, 0))`
  );
}

export const eventStoreLayer = () =>
  Layer.effect(
    MaintenanceStore,
    Effect.gen(function* () {
      const database = yield* Database;
      const execute = <A>(
        operation: string,
        run: (db: Parameters<Parameters<Database['run']>[0]>[0]) => Promise<A>
      ) =>
        Effect.tryPromise({
          try: (signal) => database.run(run, signal),
          catch: (cause) => new MaintenanceFailure({ operation, cause: databaseDiagnostic(cause) }),
        }).pipe(
          Effect.tapError((failure) =>
            Effect.logError('Profile maintenance persistence unavailable', {
              operation,
              cause: failure.cause,
            })
          ),
          Effect.withSpan(`profiles.maintenance-store.${operation}`)
        );
      return MaintenanceStore.of({
        dueAliases: (now, after) =>
          execute('due-aliases', async (db) => {
            const rows = await db
              .select({
                handle: handleClaims.handle,
                profileId: handleClaims.profileId,
                claimGeneration: handleClaims.claimGeneration,
                expiresAt: handleClaims.expiresAt,
              })
              .from(handleClaims)
              .where(
                and(
                  eq(handleClaims.kind, 'alias'),
                  lte(handleClaims.expiresAt, now),
                  after
                    ? or(
                        gt(handleClaims.expiresAt, after.expiresAt),
                        and(
                          eq(handleClaims.expiresAt, after.expiresAt),
                          gt(handleClaims.handle, after.handle)
                        )
                      )
                    : undefined
                )
              )
              .orderBy(handleClaims.expiresAt, handleClaims.handle)
              .limit(100);
            return rows.flatMap((row) =>
              row.expiresAt ? [{ ...row, expiresAt: row.expiresAt }] : []
            );
          }),
        recordWallpaperOwnership: (ownership) =>
          execute('record-wallpaper-ownership', (db) =>
            db.transaction(async (tx) => {
              await lockProfileIdentity(tx, ownership.profileId);
              if (await isProfileErased(tx, ownership.profileId)) return;
              await lockWallpaper(tx, ownership.wallpaperId);
              const deleted = await tx
                .select({ id: deletedWallpapers.wallpaperId })
                .from(deletedWallpapers)
                .where(eq(deletedWallpapers.wallpaperId, ownership.wallpaperId));
              if (deleted.length) return;
              await tx
                .insert(wallpaperOwnership)
                .values(ownership)
                .onConflictDoNothing({ target: wallpaperOwnership.wallpaperId });
            })
          ),
        recordAssetCapabilities: (capabilities) =>
          execute('record-asset-capabilities', async (db) => {
            const hdr = capabilities.terminal ? null : capabilities.hdr;
            await db
              .insert(pictureAssetCapabilities)
              .values({
                assetId: capabilities.assetId,
                revision: capabilities.revision,
                terminal: capabilities.terminal,
                hdrFormat: hdr?.format ?? null,
                hdrMotion: hdr?.motion ?? null,
                hdrGamut: hdr?.gamut ?? null,
              })
              .onConflictDoUpdate({
                target: pictureAssetCapabilities.assetId,
                set: {
                  revision: sql`greatest(${pictureAssetCapabilities.revision}, excluded.revision)`,
                  terminal: sql`excluded.terminal`,
                  hdrFormat: sql`excluded.hdr_format`,
                  hdrMotion: sql`excluded.hdr_motion`,
                  hdrGamut: sql`excluded.hdr_gamut`,
                },
                setWhere: sql`not ${pictureAssetCapabilities.terminal} and (excluded.terminal or excluded.revision > ${pictureAssetCapabilities.revision})`,
              });
          }),
        removeWallpaperOwnership: (wallpaperId, now) =>
          execute('remove-wallpaper-ownership', (db) =>
            db.transaction(async (tx) => {
              await lockWallpaper(tx, wallpaperId);
              await tx
                .insert(deletedWallpapers)
                .values({ wallpaperId, deletedAt: now })
                .onConflictDoUpdate({
                  target: deletedWallpapers.wallpaperId,
                  set: { deletedAt: now },
                });
              await tx
                .delete(wallpaperOwnership)
                .where(eq(wallpaperOwnership.wallpaperId, wallpaperId));
            })
          ),
        forgetDeletedWallpapers: (cutoff) =>
          execute('forget-deleted-wallpapers', async (db) => {
            await db.delete(deletedWallpapers).where(lte(deletedWallpapers.deletedAt, cutoff));
          }),
        expiredEvents: (cutoff, after) =>
          execute('expired-events', (db) =>
            db
              .select({ id: outboxEvents.id, createdAt: outboxEvents.createdAt })
              .from(outboxEvents)
              .where(
                and(
                  expired(cutoff),
                  after
                    ? or(
                        gt(outboxEvents.createdAt, after.createdAt),
                        and(
                          eq(outboxEvents.createdAt, after.createdAt),
                          gt(outboxEvents.id, after.id)
                        )
                      )
                    : undefined
                )
              )
              .orderBy(outboxEvents.createdAt, outboxEvents.id)
              .limit(100)
          ),
        deleteExpiredEvent: (id, cutoff) =>
          execute('delete-expired-event', async (db) => {
            const rows = await db
              .delete(outboxEvents)
              .where(and(eq(outboxEvents.id, id), expired(cutoff)))
              .returning({ id: outboxEvents.id });
            return rows.length === 1;
          }),
        // Publishing leaves available_at at the deadline of the lease that published the row, and
        // nothing moves it afterwards, so it dates the publication to within one lease.
        prunePublishedAttachments: (cutoff) =>
          execute('prune-published-attachments', async (db) => {
            const expired = db
              .select({ id: attachmentOutbox.id })
              .from(attachmentOutbox)
              .where(
                and(
                  eq(attachmentOutbox.status, 'published'),
                  lte(attachmentOutbox.availableAt, cutoff)
                )
              )
              .orderBy(attachmentOutbox.availableAt)
              .limit(100)
              .for('update', { skipLocked: true });
            const deleted = await db
              .delete(attachmentOutbox)
              .where(sql`${attachmentOutbox.id} = ANY(ARRAY(${expired}))`);
            return deleted.rowCount ?? 0;
          }),
        pendingEvents: (after) =>
          execute('pending-events', (db) =>
            db
              .select({ id: outboxEvents.id, createdAt: outboxEvents.createdAt })
              .from(outboxEvents)
              .leftJoin(profileErasures, eq(profileErasures.profileId, outboxEvents.aggregateId))
              .where(
                and(
                  inArray(outboxEvents.subject, published),
                  isNull(outboxEvents.publishedAt),
                  or(
                    ne(outboxEvents.subject, 'profile.deleted'),
                    isNotNull(profileErasures.recordedAt),
                    isNull(profileErasures.profileId)
                  ),
                  after
                    ? or(
                        gt(outboxEvents.createdAt, after.createdAt),
                        and(
                          eq(outboxEvents.createdAt, after.createdAt),
                          gt(outboxEvents.id, after.id)
                        )
                      )
                    : undefined
                )
              )
              .orderBy(outboxEvents.createdAt, outboxEvents.id)
              .limit(100)
          ),
        markPublished: (id, now) =>
          execute('mark-published', async (db) => {
            const deleted = await db
              .delete(outboxEvents)
              .where(and(eq(outboxEvents.id, id), eq(outboxEvents.subject, 'profile.deleted')))
              .returning({ id: outboxEvents.id });
            if (deleted.length) return;
            await db
              .update(outboxEvents)
              .set({ publishedAt: now })
              .where(
                and(
                  eq(outboxEvents.id, id),
                  isNull(outboxEvents.publishedAt),
                  inArray(outboxEvents.subject, ['profile.created', 'profile.updated'])
                )
              );
          }),
      });
    })
  );
