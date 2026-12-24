import { databaseFailure } from '@wallpaperdb/telemetry';
import { and, eq, lte, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import { Effect, Layer } from 'effect';
import { PublishedOutbox, RetentionFailure } from '../../capabilities/retention/index.js';
import { assetResultOutbox, sourceAcceptanceOutbox } from '../../db/schema.js';
import { databasePool } from '../database/index.js';

type Outbox = typeof assetResultOutbox | typeof sourceAcceptanceOutbox;

/** Publishing leaves `available_at` at the deadline of the lease that published the row. Nothing
 * moves it afterwards, so it dates the publication to within one lease. */
async function pruneBatch(db: ReturnType<typeof drizzle>, outbox: Outbox, cutoff: Date) {
  const expired = db
    .select({ id: outbox.id })
    .from(outbox)
    .where(and(eq(outbox.status, 'published'), lte(outbox.availableAt, cutoff)))
    .orderBy(outbox.availableAt)
    .limit(100)
    .for('update', { skipLocked: true });
  const deleted = await db.delete(outbox).where(sql`${outbox.id} = ANY(ARRAY(${expired}))`);
  return deleted.rowCount ?? 0;
}

export function publishedOutboxLayer(options: { readonly databaseUrl: string }) {
  return Layer.effect(
    PublishedOutbox,
    Effect.gen(function* () {
      const pool = yield* databasePool(options.databaseUrl, 'asset.retention', { max: 1 });
      return {
        prune: (cutoff) =>
          Effect.tryPromise({
            try: async () => {
              const db = drizzle(pool);
              const results = await pruneBatch(db, assetResultOutbox, cutoff);
              return results + (await pruneBatch(db, sourceAcceptanceOutbox, cutoff));
            },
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
