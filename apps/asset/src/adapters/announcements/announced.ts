import { withPostgresClient } from '@wallpaperdb/connections/postgres';
import { databaseFailure } from '@wallpaperdb/telemetry';
import { asc, gt } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import { Effect, Layer } from 'effect';
import {
  AnnouncedCapabilities,
  AnnouncementFailure,
} from '../../capabilities/announcements/index.js';
import { announcedCapabilities } from '../../db/schema.js';
import { databasePool } from '../database/index.js';

export function announcedCapabilitiesPostgresLayer(options: { readonly databaseUrl: string }) {
  return Layer.effect(
    AnnouncedCapabilities,
    Effect.gen(function* () {
      const pool = yield* databasePool(options.databaseUrl, 'asset.announcements', { max: 2 });
      return AnnouncedCapabilities.of({
        list: ({ after, limit }) =>
          Effect.tryPromise({
            try: async () => {
              const rows = await withPostgresClient(pool, (client) =>
                drizzle(client)
                  .select({
                    snapshot: announcedCapabilities.snapshot,
                    announcedAt: announcedCapabilities.announcedAt,
                  })
                  .from(announcedCapabilities)
                  .where(after === undefined ? undefined : gt(announcedCapabilities.assetId, after))
                  .orderBy(asc(announcedCapabilities.assetId))
                  .limit(Math.min(Math.max(1, limit), 201))
              );
              return rows.map(({ snapshot, announcedAt }) => ({
                snapshot,
                announcedAt: announcedAt.toISOString(),
              }));
            },
            catch: (cause) =>
              new AnnouncementFailure({
                operation: 'list-announced',
                cause: databaseFailure(cause),
              }),
          }).pipe(
            Effect.tapError((error) =>
              Effect.logError('Announced capabilities could not be read', {
                operation: error.operation,
                cause: error.cause,
              })
            ),
            Effect.withSpan('asset.announcements.database.list-announced')
          ),
      });
    })
  );
}
