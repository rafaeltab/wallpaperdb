import { and, eq, inArray, isNull, lte, or, sql } from 'drizzle-orm';
import { Effect, Layer } from 'effect';
import { ulid } from 'ulid';
import {
  type PictureImport,
  PictureImportStore,
  PictureImportUnavailable,
} from '../../capabilities/picture-imports/index.js';
import { profilePictureImports, profiles } from '../../db/schema.js';
import { Database, databaseDiagnostic, endPictureImport } from '../database/index.js';

const isDue = (now: Date) =>
  and(
    inArray(profilePictureImports.status, ['pending', 'retrying']),
    lte(profilePictureImports.nextAttemptAt, now),
    or(isNull(profilePictureImports.leaseUntil), lte(profilePictureImports.leaseUntil, now))
  );
const isLeased = (job: PictureImport) =>
  and(
    eq(profilePictureImports.profileId, job.profileId),
    eq(profilePictureImports.leaseToken, job.leaseToken)
  );

export const pictureImportStoreLayer = Layer.effect(
  PictureImportStore,
  Effect.gen(function* () {
    const database = yield* Database;
    const query = <A>(
      operation: string,
      run: (db: Parameters<Parameters<Database['run']>[0]>[0]) => Promise<A>
    ) =>
      Effect.tryPromise({
        try: (signal) => database.run(run, signal),
        catch: (cause) =>
          new PictureImportUnavailable({ operation, cause: databaseDiagnostic(cause) }),
      }).pipe(
        Effect.tapError((error) =>
          Effect.logError('Picture import persistence failed', { operation, cause: error.cause })
        ),
        Effect.withSpan(`pictures.import.store.${operation}`)
      );
    return PictureImportStore.of({
      due: (now, cursor) =>
        query('scan-imports', (db) =>
          db
            .select({
              profileId: profilePictureImports.profileId,
              nextAttemptAt: profilePictureImports.nextAttemptAt,
            })
            .from(profilePictureImports)
            .where(
              and(
                isDue(now),
                cursor
                  ? sql`(${profilePictureImports.nextAttemptAt}, ${profilePictureImports.profileId}) > (${cursor.nextAttemptAt.toISOString()}, ${cursor.profileId})`
                  : undefined
              )
            )
            .orderBy(profilePictureImports.nextAttemptAt, profilePictureImports.profileId)
            .limit(100)
        ),
      claim: (profileId, now, leaseDurationMs) =>
        query('claim-import', (db) =>
          db.transaction(async (tx) => {
            const [current] = await tx
              .select()
              .from(profilePictureImports)
              .where(and(eq(profilePictureImports.profileId, profileId), isDue(now)))
              .for('update', { skipLocked: true });
            if (!current?.sourceUrl) return null;
            const { sourceUrl, attempts } = current;
            const leaseToken = ulid();
            await tx
              .update(profilePictureImports)
              .set({
                attempts: attempts + 1,
                leaseToken,
                leaseUntil: new Date(now.getTime() + leaseDurationMs),
              })
              .where(eq(profilePictureImports.profileId, profileId));
            return { profileId, sourceUrl, leaseToken, attempts };
          })
        ),
      reschedule: (job, { at, attempts, retrying }) =>
        query('reschedule-import', async (db) => {
          await db
            .update(profilePictureImports)
            .set({
              ...(retrying ? { status: 'retrying' } : {}),
              attempts,
              nextAttemptAt: at,
              leaseToken: null,
              leaseUntil: null,
            })
            .where(isLeased(job));
        }),
      end: (job) =>
        query('end-import', (db) =>
          db.transaction(async (tx) => {
            await tx
              .select({ id: profiles.id })
              .from(profiles)
              .where(eq(profiles.id, job.profileId))
              .for('update');
            const leased = await tx
              .select({ profileId: profilePictureImports.profileId })
              .from(profilePictureImports)
              .where(isLeased(job))
              .for('update');
            if (leased.length > 0) await endPictureImport(tx, job.profileId);
          })
        ),
    });
  })
);
