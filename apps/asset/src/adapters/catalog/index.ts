import {
  resolveProfilePictureAsset,
  type AssetReference,
  type AssetLocation as StoredLocation,
} from '@wallpaperdb/asset-core/assets';
import { logs, SeverityNumber } from '@opentelemetry/api-logs';
import { and, eq, lt, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import { Context, Data, Effect, Layer } from 'effect';
import { Pool } from 'pg';
import {
  CatalogFailure,
  CatalogProjection,
  CatalogHealth,
  type ProjectionInput,
  type CatalogProjectionPort,
  type AssetLocation,
} from '../../capabilities/catalog/index.js';
import { Catalog, DeliveryUnavailable } from '../../capabilities/delivery/index.js';
import { catalogProcessed, profilePictureAssets, profilePictureHeads } from '../../db/schema.js';

class CatalogPersistenceError extends Data.TaggedError('CatalogPersistenceError')<{
  readonly message: string;
}> {}

export interface CatalogPostgresConfig {
  readonly databaseUrl: string;
  readonly assetBuckets?: {
    readonly profilePictures: string;
  };
}
function resolveAsset<A extends AssetLocation>(
  asset: A,
  locate: (reference: AssetReference) => StoredLocation
) {
  const location =
    'reference' in asset
      ? locate(asset.reference)
      : { bucket: asset.storageBucket, key: asset.storageKey };
  return { ...asset, storageBucket: location.bucket, storageKey: location.key };
}
function resolveInput(input: ProjectionInput, buckets: CatalogPostgresConfig['assetBuckets']) {
  const asset = input.asset;
  return {
    ...input,
    asset: asset
      ? resolveAsset(asset, (reference) => {
          if (reference.id !== asset.id)
            throw new CatalogPersistenceError({ message: 'Picture reference identity mismatch' });
          return resolveProfilePictureAsset(
            reference,
            input.profile.id,
            buckets?.profilePictures ?? ''
          );
        })
      : undefined,
  };
}
class CatalogResources extends Context.Service<
  CatalogResources,
  {
    readonly pool: Pool;
    readonly assetBuckets: CatalogPostgresConfig['assetBuckets'];
  }
>()('wallpaperdb.asset.catalog.CatalogResources') {}
/** Destroying an active PostgreSQL connection rolls back its open transaction.
 * A lost COMMIT response remains ambiguous; the occurrence ledger resolves replay. */
async function withConnection<A>(
  pool: Pool,
  signal: AbortSignal,
  run: (db: ReturnType<typeof drizzle>) => Promise<A>
): Promise<A> {
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(15000)]);
  const client = await pool.connect();
  let released = false;
  const abort = () => {
    if (!released) {
      released = true;
      client.release(true);
    }
  };
  deadline.addEventListener('abort', abort, { once: true });
  try {
    if (deadline.aborted) {
      abort();
      throw new CatalogPersistenceError({ message: 'Catalog operation cancelled' });
    }
    return await run(drizzle(client));
  } finally {
    deadline.removeEventListener('abort', abort);
    if (!released) {
      released = true;
      client.release();
    }
  }
}
type Transaction = Parameters<Parameters<ReturnType<typeof drizzle>['transaction']>[0]>[0];

async function projectProfilePicture(tx: Transaction, input: ReturnType<typeof resolveInput>) {
  if (input.asset)
    await tx
      .insert(profilePictureAssets)
      .values({
        ...input.asset,
        profileId: input.profile.id,
        createdAt: new Date(input.asset.createdAt),
      })
      .onConflictDoNothing();
  const head = {
    profileId: input.profile.id,
    version: input.profile.version,
    pictureId: input.profile.pictureId,
    updatedAt: new Date(input.profile.updatedAt),
  };
  await tx
    .insert(profilePictureHeads)
    .values(head)
    .onConflictDoUpdate({
      target: profilePictureHeads.profileId,
      set: head,
      setWhere: lt(profilePictureHeads.version, input.profile.version),
    });
}

const implementations = Layer.effectContext(
  Effect.gen(function* () {
    const { pool, assetBuckets } = yield* CatalogResources;
    const execute =
      <A>(run: (db: ReturnType<typeof drizzle>) => Promise<A>) =>
      (signal: AbortSignal) =>
        withConnection(pool, signal, run);
    const project: CatalogProjectionPort = {
      accept: (external) =>
        Effect.tryPromise({
          try: async (signal) => {
            // Resolve the storage convention before opening the catalog transaction.
            const input = resolveInput(external, assetBuckets);
            return withConnection(pool, signal, (db) =>
              db.transaction(async (tx) => {
                const inserted = await tx
                  .insert(catalogProcessed)
                  .values({ source: input.occurrence.source, occurrenceId: input.occurrence.id })
                  .onConflictDoNothing()
                  .returning();
                if (inserted.length === 0) return;
                await projectProfilePicture(tx, input);
              })
            );
          },
          catch: (cause) => new CatalogFailure({ operation: 'commit', cause }),
        }).pipe(
          Effect.tapError((error) => Effect.logError('Catalog projection failed', error)),
          Effect.withSpan('asset.catalog.accept')
        ),
    };
    const catalog: Catalog = {
      findCurrentPicture: (id) =>
        Effect.tryPromise({
          try: execute(
            async (db) =>
              (
                await db
                  .select({ asset: profilePictureAssets })
                  .from(profilePictureAssets)
                  .innerJoin(
                    profilePictureHeads,
                    and(
                      eq(profilePictureHeads.pictureId, profilePictureAssets.id),
                      eq(profilePictureHeads.profileId, profilePictureAssets.profileId)
                    )
                  )
                  .where(eq(profilePictureAssets.id, id))
                  .limit(1)
              )[0]?.asset ?? null
          ),
          catch: (cause) => new DeliveryUnavailable({ operation: 'find-picture', cause }),
        }).pipe(
          Effect.tapError((error) => Effect.logError('Catalog read failed', error)),
          Effect.withSpan('asset.catalog.find-picture')
        ),
    };
    return Context.make(CatalogProjection, project).pipe(
      Context.add(Catalog, catalog),
      Context.add(CatalogHealth, {
        check: Effect.tryPromise({
          try: execute((db) => db.execute(sql`SELECT 1`)),
          catch: (cause) => new CatalogFailure({ operation: 'health', cause }),
        }).pipe(
          Effect.as(true),
          Effect.catch(() => Effect.succeed(false))
        ),
      })
    );
  })
);
export function CatalogPostgresLayer(config: CatalogPostgresConfig) {
  const resources = Layer.effect(
    CatalogResources,
    Effect.gen(function* () {
      const pool = yield* Effect.acquireRelease(
        Effect.sync(() => {
          const pool = new Pool({
            connectionString: config.databaseUrl,
            max: 10,
            connectionTimeoutMillis: 5000,
            statement_timeout: 10000,
            idle_in_transaction_session_timeout: 10000,
            query_timeout: 15000,
            options: '-c client_connection_check_interval=100',
          });
          // Idle connections can fail outside a query. Handle the pool event so
          // the next health/read operation can report database unavailability.
          pool.on('error', (cause) =>
            logs.getLogger('asset.catalog').emit({
              severityNumber: SeverityNumber.ERROR,
              body: 'Catalog idle connection failed',
              attributes: { 'error.type': cause.name, 'error.message': cause.message },
            })
          );
          return pool;
        }),
        (pool) => Effect.promise(() => pool.end())
      );
      yield* Effect.tryPromise({
        try: (signal) => withConnection(pool, signal, (db) => db.execute(sql`SELECT 1`)),
        catch: (cause) => new CatalogFailure({ operation: 'connect', cause }),
      });
      return { pool, assetBuckets: config.assetBuckets };
    })
  );
  return implementations.pipe(Layer.provide(resources));
}
