import {
  PROFILE_CREATED_SUBJECT,
  PROFILE_UPDATED_SUBJECT,
  ProfileCreatedEventSchema,
  ProfileUpdatedEventSchema,
} from '@wallpaperdb/events';
import { and, asc, eq, gt, inArray } from 'drizzle-orm';
import { Effect, Layer } from 'effect';
import {
  AccessExportErased,
  AccessExportUnavailable,
  type ExportedProfile,
  type ExportedProfileEvent,
  ProfileRecordStore,
} from '../../capabilities/access-export/index.js';
import { outboxEvents, profiles, wallpaperOwnership } from '../../db/schema.js';
import {
  activeProfileAliases,
  Database,
  databaseDiagnostic,
  isProfileErased,
} from '../database/index.js';

function exportedProfile({
  pictureAssetId: _picture,
  ...profile
}: typeof profiles.$inferSelect): ExportedProfile {
  return profile;
}
function normalizeStoredPayload(payload: unknown): unknown {
  if (
    typeof payload === 'object' &&
    payload !== null &&
    'change' in payload &&
    typeof payload.change === 'object' &&
    payload.change !== null &&
    'type' in payload.change &&
    payload.change.type === 'picture-changed' &&
    'asset' in payload.change &&
    payload.change.asset !== null
  )
    return { ...payload, change: { ...payload.change, asset: null } };
  return payload;
}

function exportedEvent(row: typeof outboxEvents.$inferSelect): ExportedProfileEvent {
  const event =
    row.subject === PROFILE_CREATED_SUBJECT
      ? ProfileCreatedEventSchema.parse({ change: { type: 'created' }, ...row.payload })
      : ProfileUpdatedEventSchema.parse(normalizeStoredPayload(row.payload));
  return {
    id: event.eventId,
    type: event.eventType,
    occurredAt: event.timestamp,
    change: event.change,
    profile: event.profile,
  };
}

const unavailable = (cause: unknown) =>
  new AccessExportUnavailable({ owner: 'user', cause: databaseDiagnostic(cause) });
const reported = <A, E>(operation: Effect.Effect<A, E | AccessExportUnavailable>) =>
  operation.pipe(
    Effect.tapError((error) =>
      error instanceof AccessExportUnavailable
        ? Effect.logError('Access export records could not be read', { cause: error.cause })
        : Effect.void
    )
  );

export const profileRecordStoreLayer = Layer.effect(
  ProfileRecordStore,
  Effect.gen(function* () {
    const database = yield* Database;
    return ProfileRecordStore.of({
      read: (profileId, eventsAfter) =>
        Effect.tryPromise({
          try: (signal) =>
            database.run(
              (db) =>
                db.transaction(
                  async (tx) => {
                    if (await isProfileErased(tx, profileId)) return null;
                    const [row] = await tx
                      .select()
                      .from(profiles)
                      .where(eq(profiles.id, profileId));
                    const aliases = await activeProfileAliases(tx, profileId);
                    const events = await tx
                      .select()
                      .from(outboxEvents)
                      .where(
                        and(
                          eq(outboxEvents.aggregateId, profileId),
                          inArray(outboxEvents.subject, [
                            PROFILE_CREATED_SUBJECT,
                            PROFILE_UPDATED_SUBJECT,
                          ]),
                          gt(outboxEvents.createdAt, eventsAfter)
                        )
                      )
                      .orderBy(asc(outboxEvents.createdAt), asc(outboxEvents.id));
                    const owned = await tx
                      .select({ wallpaperId: wallpaperOwnership.wallpaperId })
                      .from(wallpaperOwnership)
                      .where(eq(wallpaperOwnership.profileId, profileId))
                      .orderBy(asc(wallpaperOwnership.wallpaperId));
                    return {
                      profile: row ? exportedProfile(row) : null,
                      pictureAssetId: row?.pictureAssetId ?? null,
                      aliases: aliases.map(({ handle, createdAt, expiresAt }) => ({
                        handle,
                        createdAt,
                        expiresAt,
                      })),
                      events: events.map(exportedEvent),
                      ownedWallpaperIds: owned.map(({ wallpaperId }) => wallpaperId),
                    };
                  },
                  { isolationLevel: 'repeatable read', accessMode: 'read only' }
                ),
              signal
            ),
          catch: unavailable,
        }).pipe(
          Effect.flatMap((records) =>
            records ? Effect.succeed(records) : Effect.fail(new AccessExportErased())
          ),
          reported,
          Effect.withSpan('access-export.records.read')
        ),
      isErased: (profileId) =>
        Effect.tryPromise({
          try: (signal) => database.run((db) => isProfileErased(db, profileId), signal),
          catch: unavailable,
        }).pipe(reported, Effect.withSpan('access-export.records.is-erased')),
    });
  })
);
