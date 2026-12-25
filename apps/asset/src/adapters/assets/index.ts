import { HeadBucketCommand, S3Client } from '@aws-sdk/client-s3';
import { logs, SeverityNumber } from '@opentelemetry/api-logs';
import { Context, Data, Effect, Layer } from 'effect';
import { Pool } from 'pg';

class HealthProbeFailure extends Data.TaggedError('HealthProbeFailure')<{
  readonly operation: string;
  readonly cause: unknown;
}> {}

export interface AssetHealth {
  check(): Effect.Effect<void, HealthProbeFailure>;
}
export const AssetHealth = Context.Service<AssetHealth>('wallpaperdb.asset.assets.AssetHealth');

export interface DatabaseHealth {
  readonly check: Effect.Effect<boolean>;
}
export const DatabaseHealth = Context.Service<DatabaseHealth>(
  'wallpaperdb.asset.assets.DatabaseHealth'
);

export interface S3HealthConfig {
  endpoint?: string;
  region: string;
  accessKeyId: string;
  secretAccessKey: string;
  bucket: string;
  readTimeoutMs?: number;
}

const logProbeFailure = ({ operation, cause }: HealthProbeFailure) =>
  Effect.logError('Asset health probe failed', { operation, cause });

export const s3HealthLayer = (config: S3HealthConfig) =>
  Layer.effect(
    AssetHealth,
    Effect.gen(function* () {
      const client = yield* Effect.acquireRelease(
        Effect.sync(
          () =>
            new S3Client({
              endpoint: config.endpoint,
              region: config.region,
              forcePathStyle: true,
              credentials: {
                accessKeyId: config.accessKeyId,
                secretAccessKey: config.secretAccessKey,
              },
              maxAttempts: 2,
            })
        ),
        (client) => Effect.sync(() => client.destroy())
      );
      return AssetHealth.of({
        check: () =>
          Effect.tryPromise({
            try: (signal) =>
              client.send(new HeadBucketCommand({ Bucket: config.bucket }), {
                abortSignal: AbortSignal.any([
                  signal,
                  AbortSignal.timeout(config.readTimeoutMs ?? 30000),
                ]),
              }),
            catch: (cause) => new HealthProbeFailure({ operation: 'storage_health', cause }),
          }).pipe(Effect.tapError(logProbeFailure), Effect.asVoid),
      });
    })
  );

export function databaseHealthLayer(config: { readonly databaseUrl: string }) {
  return Layer.effect(
    DatabaseHealth,
    Effect.gen(function* () {
      const pool = yield* Effect.acquireRelease(
        Effect.sync(() => {
          const pool = new Pool({
            connectionString: config.databaseUrl,
            max: 2,
            connectionTimeoutMillis: 5000,
            statement_timeout: 5000,
            query_timeout: 5000,
          });
          pool.on('error', (cause) =>
            logs.getLogger('asset.database').emit({
              severityNumber: SeverityNumber.ERROR,
              body: 'Database health idle connection failed',
              attributes: { 'error.type': cause.name, 'error.message': cause.message },
            })
          );
          return pool;
        }),
        (pool) => Effect.promise(() => pool.end())
      );
      const ping = Effect.tryPromise({
        try: async (signal) => {
          const deadline = AbortSignal.any([signal, AbortSignal.timeout(5000)]);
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
              throw new HealthProbeFailure({
                operation: 'database_health',
                cause: 'aborted',
              });
            }
            await client.query('SELECT 1');
          } finally {
            deadline.removeEventListener('abort', abort);
            if (!released) {
              released = true;
              client.release();
            }
          }
        },
        catch: (cause) => new HealthProbeFailure({ operation: 'database_health', cause }),
      });
      yield* ping;
      return DatabaseHealth.of({
        check: ping.pipe(
          Effect.tapError(logProbeFailure),
          Effect.as(true),
          Effect.catch(() => Effect.succeed(false))
        ),
      });
    })
  );
}
