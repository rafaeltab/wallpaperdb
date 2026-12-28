import { withPostgresClient } from '@wallpaperdb/connections/postgres';
import { databaseFailure } from '@wallpaperdb/telemetry';
import { and, eq, exists, gt, lte, or, type SQL, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import { alias } from 'drizzle-orm/pg-core';
import { Effect, Layer } from 'effect';
import { PublishedOutbox, RetentionFailure } from '../../capabilities/retention/index.js';
import {
  assetResultOutbox,
  capabilityAnnouncements,
  sourceAcceptanceOutbox,
} from '../../db/schema.js';
import { databasePool } from '../database/index.js';

type Database = ReturnType<typeof drizzle>;
/** `analysis_inputs` also dates its publication, but stays: it records each Asset's first Default
 * Source, and only that record tells a late reader why the bytes are gone. */
type Outbox =
  | typeof assetResultOutbox
  | typeof sourceAcceptanceOutbox
  | typeof capabilityAnnouncements;

/** Publishing leaves `available_at` at the deadline of the lease that published the row. Nothing
 * moves it afterwards, so it dates the publication to within one lease. */
async function pruneBatch(
  db: Database,
  outbox: Outbox,
  cutoff: Date,
  settled: SQL | undefined = eq(outbox.status, 'published')
) {
  const expired = db
    .select({ id: outbox.id })
    .from(outbox)
    .where(and(settled, lte(outbox.availableAt, cutoff)))
    .orderBy(outbox.availableAt)
    .limit(100)
    .for('update', { skipLocked: true });
  const deleted = await db.delete(outbox).where(sql`${outbox.id} = ANY(ARRAY(${expired}))`);
  return deleted.rowCount ?? 0;
}

/** A quarantined snapshot can no longer be recovered once its Asset has a newer one. The newer one
 * was published later, so the oldest rows go first and never leave such a snapshot behind. */
function pruneAnnouncements(db: Database, cutoff: Date) {
  const newer = alias(capabilityAnnouncements, 'newer');
  const superseded = db
    .select({ id: newer.id })
    .from(newer)
    .where(
      and(
        eq(newer.assetId, capabilityAnnouncements.assetId),
        gt(newer.position, capabilityAnnouncements.position)
      )
    );
  return pruneBatch(
    db,
    capabilityAnnouncements,
    cutoff,
    or(
      eq(capabilityAnnouncements.status, 'published'),
      and(eq(capabilityAnnouncements.status, 'quarantined'), exists(superseded))
    )
  );
}

export function publishedOutboxLayer(options: { readonly databaseUrl: string }) {
  return Layer.effect(
    PublishedOutbox,
    Effect.gen(function* () {
      const pool = yield* databasePool(options.databaseUrl, 'asset.retention', { max: 1 });
      return {
        prune: (cutoff) =>
          Effect.tryPromise({
            try: () =>
              withPostgresClient(pool, async (client) => {
                const db = drizzle(client);
                const results = await pruneBatch(db, assetResultOutbox, cutoff);
                const acceptances = await pruneBatch(db, sourceAcceptanceOutbox, cutoff);
                return results + acceptances + (await pruneAnnouncements(db, cutoff));
              }),
            catch: (cause) =>
              new RetentionFailure({ operation: 'prune', cause: databaseFailure(cause) }),
          }).pipe(
            Effect.tapError((error) =>
              Effect.logError('Published outbox pruning failed', {
                operation: error.operation,
                cause: error.cause,
              })
            ),
            Effect.withSpan('asset.retention.database.prune')
          ),
      };
    })
  );
}
