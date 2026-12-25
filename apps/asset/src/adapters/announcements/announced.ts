import { databaseFailure } from '@wallpaperdb/telemetry';
import { and, asc, eq, gt } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import { Effect, Layer } from 'effect';
import {
  AnnouncedCapabilities,
  AnnouncementFailure,
} from '../../capabilities/announcements/index.js';
import { announcedCapabilities, ownedAssets } from '../../db/schema.js';
import { databasePool } from '../database/index.js';

export function announcedCapabilitiesPostgresLayer(options: { readonly databaseUrl: string }) {
  return Layer.effect(
    AnnouncedCapabilities,
    Effect.gen(function* () {
      const pool = yield* databasePool(options.databaseUrl, 'asset.announcements', { max: 2 });
      const db = drizzle(pool);
      return AnnouncedCapabilities.of({
        list: ({ assetType, after, limit }) =>
          Effect.tryPromise({
            try: async () => {
              const rows = await db
                .select({
                  snapshot: announcedCapabilities.snapshot,
                  announcedAt: announcedCapabilities.announcedAt,
                })
                .from(announcedCapabilities)
                .innerJoin(ownedAssets, eq(ownedAssets.id, announcedCapabilities.assetId))
                .where(
                  and(
                    eq(ownedAssets.assetType, assetType),
                    after === undefined ? undefined : gt(announcedCapabilities.assetId, after)
                  )
                )
                .orderBy(asc(announcedCapabilities.assetId))
                .limit(limit);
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
