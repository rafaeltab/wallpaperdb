import { and, asc, eq, isNull, lte } from 'drizzle-orm';
import { Effect, Layer } from 'effect';
import { ErasureFailure, ErasureStore } from '../../capabilities/erasure/index.js';
import { profileErasures } from '../../db/schema.js';
import { currentTrace, Database, databaseDiagnostic, eraseProfile } from '../database/index.js';

const unfinished = isNull(profileErasures.expiresAt);

export const erasureStoreLayer = Layer.effect(
  ErasureStore,
  Effect.gen(function* () {
    const database = yield* Database;
    const query = <A>(
      operation: string,
      run: (db: Parameters<Parameters<Database['run']>[0]>[0]) => Promise<A>
    ) =>
      Effect.tryPromise({
        try: (signal) => database.run(run, signal),
        catch: (cause) => new ErasureFailure({ operation, cause: databaseDiagnostic(cause) }),
      }).pipe(
        Effect.tapError((failure) =>
          Effect.logError('Erasure persistence failed', { operation, cause: failure.cause })
        ),
        Effect.withSpan(`erasure.store.${operation}`)
      );
    return ErasureStore.of({
      begin: (profileId, now) =>
        currentTrace.pipe(
          Effect.flatMap((metadata) =>
            query('begin', (db) =>
              db.transaction((tx) => eraseProfile(tx, profileId, now, metadata))
            )
          )
        ),
      claimIdentityDeletion: (now, leaseUntil) =>
        query('claim-identity-deletion', (db) =>
          db.transaction(async (tx) => {
            const [due] = await tx
              .select({ profileId: profileErasures.profileId, attempts: profileErasures.attempts })
              .from(profileErasures)
              .where(and(unfinished, lte(profileErasures.nextAttemptAt, now)))
              .orderBy(asc(profileErasures.nextAttemptAt))
              .limit(1)
              .for('update', { skipLocked: true });
            if (!due) return null;
            await tx
              .update(profileErasures)
              .set({ attempts: due.attempts + 1, nextAttemptAt: leaseUntil })
              .where(eq(profileErasures.profileId, due.profileId));
            return due;
          })
        ),
      retryIdentityDeletion: (profileId, at) =>
        query('retry-identity-deletion', async (db) => {
          await db
            .update(profileErasures)
            .set({ nextAttemptAt: at })
            .where(and(eq(profileErasures.profileId, profileId), unfinished));
        }),
      confirmIdentityDeletion: (profileId, expiresAt) =>
        query('confirm-identity-deletion', async (db) => {
          await db
            .update(profileErasures)
            .set({ expiresAt })
            .where(and(eq(profileErasures.profileId, profileId), unfinished));
        }),
      removeExpired: (now) =>
        query('remove-expired', async (db) => {
          await db.delete(profileErasures).where(lte(profileErasures.expiresAt, now));
        }),
    });
  })
);
