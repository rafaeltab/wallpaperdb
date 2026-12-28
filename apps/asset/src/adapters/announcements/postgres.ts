import { withPostgresClient } from '@wallpaperdb/connections/postgres';
import { databaseFailure } from '@wallpaperdb/telemetry';
import { logs, SeverityNumber } from '@opentelemetry/api-logs';
import { and, asc, eq, gt, isNull, lt, ne, notExists, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import { alias } from 'drizzle-orm/pg-core';
import { Effect, Layer } from 'effect';
import { Pool } from 'pg';
import {
  AnnouncementFailure,
  AnnouncementOutbox,
  type AnnouncementOutboxPort,
} from '../../capabilities/announcements/index.js';
import { assetDeletions, capabilityAnnouncements } from '../../db/schema.js';

type Database = ReturnType<typeof drizzle>;
const table = capabilityAnnouncements;
const other = alias(table, 'other');

const outboxOver = (pool: Pool): AnnouncementOutboxPort => {
  const run = <A>(operation: string, work: (db: Database) => Promise<A>) =>
    Effect.tryPromise({
      try: () => withPostgresClient(pool, (client) => work(drizzle(client))),
      catch: (cause) => new AnnouncementFailure({ operation, cause: databaseFailure(cause) }),
    }).pipe(
      Effect.tapError((error) =>
        Effect.logError('Capability announcement persistence failed', {
          operation,
          cause: error.cause,
        })
      ),
      Effect.withSpan(`asset.announcements.database.${operation}`)
    );
  return {
    pending: (limit) =>
      run('pending', async (db) => {
        const rows = await db
          .select()
          .from(table)
          .where(
            and(
              eq(table.status, 'pending'),
              notExists(
                db
                  .select({ id: other.id })
                  .from(other)
                  .where(
                    and(
                      eq(other.assetId, table.assetId),
                      eq(other.status, 'pending'),
                      lt(other.position, table.position)
                    )
                  )
              )
            )
          )
          .orderBy(asc(table.position))
          .limit(limit);
        return rows.map(({ id, applicationId, snapshot, announcedAt, context }) => ({
          id,
          applicationId,
          snapshot,
          announcedAt: announcedAt.toISOString(),
          ...(context ? { context } : {}),
        }));
      }),
    published: (id) =>
      run('published', async (db) => {
        await db
          .update(table)
          .set({ status: 'published', availableAt: sql`now()` })
          .where(and(eq(table.id, id), eq(table.status, 'pending')));
      }),
    quarantine: (id) =>
      run('quarantine', async (db) => {
        await db
          .update(table)
          .set({ status: 'quarantined' })
          .where(and(eq(table.id, id), eq(table.status, 'pending')));
      }),
    pendingAlerts: (applicationIds, limit) =>
      run('pending-alerts', async (db) => {
        const rows = await db
          .select()
          .from(table)
          .where(and(eq(table.status, 'quarantined'), isNull(table.notifiedAt)))
          .orderBy(
            sql`${table.applicationId} = ANY(${sql.param(applicationIds)}::text[]) DESC`,
            asc(table.position)
          )
          .limit(limit);
        return rows.map(({ id, assetId, applicationId, notificationId, context }) => ({
          id,
          assetId,
          applicationId,
          notificationId,
          ...(context ? { context } : {}),
        }));
      }),
    alerted: ({ id, notificationId }) =>
      run('alerted', async (db) => {
        await db
          .update(table)
          .set({ notifiedAt: sql`now()` })
          .where(and(eq(table.id, id), eq(table.notificationId, notificationId)));
      }),
    recover: (id) =>
      run('recover', async (db) => {
        const recovered = await db
          .update(table)
          .set({
            status: 'pending',
            notifiedAt: null,
            notificationId: sql`gen_random_uuid()::text`,
          })
          .where(
            and(
              eq(table.id, id),
              eq(table.status, 'quarantined'),
              // Deletions outlive pruned announcements, so an ended Asset stays ended.
              notExists(
                db
                  .select({ id: assetDeletions.assetId })
                  .from(assetDeletions)
                  .where(
                    and(
                      eq(assetDeletions.assetId, table.assetId),
                      ne(assetDeletions.deliveryRevision, table.revision)
                    )
                  )
              ),
              notExists(
                db
                  .select({ id: other.id })
                  .from(other)
                  .where(and(eq(other.assetId, table.assetId), gt(other.position, table.position)))
              )
            )
          )
          .returning({ id: table.id });
        return recovered.length === 1;
      }),
  };
};

export function announcementPostgresLayer(options: { readonly databaseUrl: string }) {
  return Layer.effect(
    AnnouncementOutbox,
    Effect.gen(function* () {
      const pool = yield* Effect.acquireRelease(
        Effect.sync(() => {
          const pool = new Pool({
            connectionString: options.databaseUrl,
            max: 2,
            connectionTimeoutMillis: 5000,
            statement_timeout: 10000,
          });
          pool.on('error', (cause) =>
            logs.getLogger('asset.announcements').emit({
              severityNumber: SeverityNumber.ERROR,
              body: 'Idle capability announcement database connection failed',
              attributes: { 'error.type': cause.name, 'error.message': cause.message },
            })
          );
          return pool;
        }),
        (pool) => Effect.promise(() => pool.end())
      );
      return outboxOver(pool);
    })
  );
}
