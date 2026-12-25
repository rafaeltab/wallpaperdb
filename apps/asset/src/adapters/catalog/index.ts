import { createHash } from 'node:crypto';
import {
  resolveOriginalAsset,
  resolveVariantAsset,
  resolveProfilePictureAsset,
  type AssetReference,
  type AssetLocation as StoredLocation,
} from '@wallpaperdb/asset-core/assets';
import { logs, SeverityNumber } from '@opentelemetry/api-logs';
import { recordCounter, recordHistogram } from '@wallpaperdb/telemetry';
import { and, asc, eq, gte, lt, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import { Context, Data, Effect, Layer } from 'effect';
import { Pool } from 'pg';
import {
  availableFormat,
  CatalogFailure,
  CatalogOutbox,
  CatalogProjection,
  CatalogHealth,
  type AvailableNotification,
  type CatalogOutboxPort,
  type ProjectionInput,
  type CatalogProjectionPort,
  type AssetLocation,
} from '../../capabilities/catalog/index.js';
import { Catalog, DeliveryUnavailable } from '../../capabilities/delivery/index.js';
import {
  catalogOutbox,
  catalogProcessed,
  catalogTargets,
  profilePictureAssets,
  profilePictureHeads,
  variants,
  wallpapers,
} from '../../db/schema.js';
import { storeGeometry, withRememberedGeometry } from './geometry.js';

class CatalogPersistenceError extends Data.TaggedError('CatalogPersistenceError')<{
  readonly message: string;
}> {}

export interface CatalogPostgresConfig {
  readonly databaseUrl: string;
  readonly assetBuckets?: {
    readonly wallpapers: string;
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
  if (input.kind === 'wallpaper')
    return {
      ...input,
      wallpaper: resolveAsset(input.wallpaper, (reference) => {
        if (reference.id !== input.wallpaper.id)
          throw new CatalogPersistenceError({ message: 'Original reference identity mismatch' });
        return resolveOriginalAsset(reference, input.wallpaper.mimeType, buckets?.wallpapers ?? '');
      }),
    };
  if (input.kind === 'variant')
    return {
      ...input,
      variant: resolveAsset(input.variant, (reference) =>
        resolveVariantAsset(reference, input.variant, buckets?.wallpapers ?? '')
      ),
    };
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
 * A lost COMMIT response remains ambiguous; the occurrence/target ledgers resolve replay. */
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
const stableId = (parts: readonly string[]) =>
  createHash('sha256').update(JSON.stringify(parts)).digest('hex');
function notification(
  input: Exclude<ProjectionInput, { kind: 'profile' }>
): AvailableNotification | null {
  const asset = input.kind === 'wallpaper' ? input.wallpaper : input.variant;
  const format = availableFormat(asset.mimeType);
  if (!format) return null;
  return {
    id: stableId([input.occurrence.source, input.occurrence.id]),
    timestamp: input.occurredAt,
    causationId: input.occurrence.id,
    causationSource: input.occurrence.source,
    correlationId: input.correlationId,
    traceparent: input.traceparent,
    tracestate: input.tracestate,
    variant: {
      wallpaperId: input.kind === 'wallpaper' ? input.wallpaper.id : input.variant.wallpaperId,
      width: asset.width,
      height: asset.height,
      fileSizeBytes: asset.fileSizeBytes,
      format,
      createdAt: asset.createdAt,
    },
  };
}
const observeQuery =
  (table: string, operation: string) =>
  <A, E>(effect: Effect.Effect<A, E>) =>
    Effect.suspend(() => {
      const started = Date.now();
      return effect.pipe(
        Effect.tap((result) =>
          Effect.sync(() => {
            const attributes = { table, operation };
            recordCounter(
              'db.queries.total',
              1,
              operation.startsWith('find_')
                ? { ...attributes, found: String(result !== null) }
                : attributes
            );
            recordHistogram('db.query_duration_ms', Date.now() - started, attributes);
          })
        )
      );
    });
const observeProjection =
  (input: ProjectionInput) =>
  <E>(effect: Effect.Effect<void, E>) => {
    if (input.kind === 'profile') return effect;
    const original = input.kind === 'wallpaper';
    // Count successful projection transactions, including accepted replay no-ops.
    return effect.pipe(
      observeQuery(original ? 'wallpapers' : 'variants', original ? 'upsert' : 'insert')
    );
  };
type Transaction = Parameters<Parameters<ReturnType<typeof drizzle>['transaction']>[0]>[0];

async function projectProfilePicture(
  tx: Transaction,
  input: Extract<ReturnType<typeof resolveInput>, { kind: 'profile' }>
) {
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
                if (input.kind === 'profile') {
                  await projectProfilePicture(tx, input);
                  return;
                }
                const target =
                  input.kind === 'wallpaper'
                    ? ['wallpaper', input.wallpaper.id]
                    : [
                        'variant',
                        input.variant.wallpaperId,
                        input.variant.storageBucket,
                        input.variant.storageKey,
                      ];
                const claimed = await tx
                  .insert(catalogTargets)
                  .values({ id: stableId(target) })
                  .onConflictDoNothing()
                  .returning();
                if (claimed.length === 0) return;
                let output = notification(input);
                if (input.kind === 'wallpaper') {
                  await tx
                    .insert(wallpapers)
                    .values({
                      ...input.wallpaper,
                      createdAt: new Date(input.wallpaper.createdAt),
                    })
                    .onConflictDoNothing();
                  const [stored] = await tx
                    .select()
                    .from(wallpapers)
                    .where(eq(wallpapers.id, input.wallpaper.id))
                    .limit(1);
                  if (!stored)
                    throw new CatalogPersistenceError({
                      message: 'Committed wallpaper is missing',
                    });
                  output = notification({
                    ...input,
                    wallpaper: { ...stored, createdAt: stored.createdAt.toISOString() },
                  });
                } else {
                  // Old variants have random IDs and may inherit the parent's bucket.
                  // Claiming the logical target serializes reconciliation across replicas.
                  const [existing] = await tx
                    .select({ asset: variants, parentMimeType: wallpapers.mimeType })
                    .from(variants)
                    .leftJoin(wallpapers, eq(wallpapers.id, variants.wallpaperId))
                    .where(
                      and(
                        eq(variants.wallpaperId, input.variant.wallpaperId),
                        eq(variants.storageKey, input.variant.storageKey),
                        eq(
                          sql<string>`coalesce(${variants.storageBucket}, ${wallpapers.storageBucket})`,
                          input.variant.storageBucket
                        )
                      )
                    )
                    .orderBy(asc(variants.createdAt), asc(variants.id))
                    .limit(1);
                  if (existing) {
                    output = notification({
                      ...input,
                      variant: {
                        ...existing.asset,
                        storageBucket: existing.asset.storageBucket ?? input.variant.storageBucket,
                        mimeType: existing.parentMimeType ?? input.variant.mimeType,
                        createdAt: existing.asset.createdAt.toISOString(),
                      },
                    });
                  } else {
                    await tx.insert(variants).values({
                      ...input.variant,
                      id: `var_${stableId([input.variant.wallpaperId, input.variant.storageBucket, input.variant.storageKey])}`,
                      createdAt: new Date(input.variant.createdAt),
                    });
                  }
                }
                if (!output) return;
                await tx
                  .insert(catalogOutbox)
                  .values({
                    id: output.id,
                    wallpaperId: output.variant.wallpaperId,
                    notification: output,
                  })
                  .onConflictDoNothing();
              })
            );
          },
          catch: (cause) => new CatalogFailure({ operation: 'commit', cause }),
        }).pipe(
          observeProjection(external),
          Effect.tapError((error) => Effect.logError('Catalog projection failed', error)),
          Effect.withSpan('asset.catalog.accept')
        ),
    };
    const outbox: CatalogOutboxPort = {
      listPending: (limit) =>
        Effect.tryPromise({
          try: execute(async (db) => {
            const rows = await db
              .select({ notification: catalogOutbox.notification })
              .from(catalogOutbox)
              .innerJoin(wallpapers, eq(wallpapers.id, catalogOutbox.wallpaperId))
              .orderBy(asc(catalogOutbox.createdAt), asc(catalogOutbox.id))
              .limit(Math.max(1, Math.min(100, Math.floor(limit) || 1)));
            return rows.map((row) => row.notification);
          }),
          catch: (cause) => new CatalogFailure({ operation: 'list-pending', cause }),
        }).pipe(
          Effect.tapError((error) => Effect.logError('Catalog outbox read failed', error)),
          Effect.withSpan('asset.catalog.outbox.pending')
        ),
      markPublished: (id) =>
        Effect.tryPromise({
          try: execute(async (db) => {
            await db.delete(catalogOutbox).where(eq(catalogOutbox.id, id));
          }),
          catch: (cause) => new CatalogFailure({ operation: 'mark-published', cause }),
        }).pipe(
          Effect.tapError((error) =>
            Effect.logError('Catalog outbox acknowledgement failed', error)
          ),
          Effect.withSpan('asset.catalog.outbox.published')
        ),
    };
    const catalog: Catalog = {
      findWallpaper: (id) =>
        Effect.tryPromise({
          try: execute(async (db) =>
            withRememberedGeometry(
              (await db.select().from(wallpapers).where(eq(wallpapers.id, id)).limit(1))[0]
            )
          ),
          catch: (cause) => new DeliveryUnavailable({ operation: 'find-wallpaper', cause }),
        }).pipe(
          observeQuery('wallpapers', 'find_by_id'),
          Effect.tapError((error) => Effect.logError('Catalog read failed', error)),
          Effect.withSpan('asset.catalog.find-wallpaper')
        ),
      findSmallestVariant: (id, minWidth, minHeight) =>
        Effect.tryPromise({
          try: execute(async (db) =>
            withRememberedGeometry(
              (
                await db
                  .select({
                    id: variants.id,
                    storageKey: variants.storageKey,
                    storageBucket: sql<string>`coalesce(${variants.storageBucket}, ${wallpapers.storageBucket})`,
                    width: variants.width,
                    height: variants.height,
                    inspectedGeometry: variants.inspectedGeometry,
                  })
                  .from(variants)
                  .innerJoin(wallpapers, eq(wallpapers.id, variants.wallpaperId))
                  .where(
                    and(
                      eq(variants.wallpaperId, id),
                      gte(variants.width, minWidth),
                      gte(variants.height, minHeight)
                    )
                  )
                  .orderBy(
                    sql`${variants.width}::bigint * ${variants.height}::bigint`,
                    asc(variants.id)
                  )
                  .limit(1)
              )[0]
            )
          ),
          catch: (cause) => new DeliveryUnavailable({ operation: 'find-variant', cause }),
        }).pipe(
          observeQuery('variants', 'find_smallest_suitable'),
          Effect.tapError((error) => Effect.logError('Catalog read failed', error)),
          Effect.withSpan('asset.catalog.find-variant')
        ),
      rememberGeometry: (target, inspectedGeometry) =>
        Effect.tryPromise({
          try: execute((db) => storeGeometry(db, target, inspectedGeometry)),
          catch: (cause) => new DeliveryUnavailable({ operation: 'remember-geometry', cause }),
        }).pipe(
          observeQuery(
            target.source === 'original' ? 'wallpapers' : 'variants',
            'remember_geometry'
          ),
          Effect.tapError((error) => Effect.logError('Catalog geometry write failed', error)),
          Effect.withSpan('asset.catalog.remember-geometry')
        ),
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
      Context.add(CatalogOutbox, outbox),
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
