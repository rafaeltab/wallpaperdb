import { ListObjectsV2Command, S3Client } from '@aws-sdk/client-s3';
import { Effect, Layer } from 'effect';
import {
  type FileIdentity,
  ReconciliationFailure,
  StoredFiles,
} from '../../capabilities/reconciliation/index.js';

interface Options {
  readonly endpoint: string;
  readonly region: string;
  readonly accessKeyId: string;
  readonly secretAccessKey: string;
  readonly bucket: string;
  readonly pageSize?: number;
}

const prefix = 'asset-layout-1/';
const id = '([A-Za-z0-9_-]{1,128})';
const candidate = new RegExp(`^${prefix}private/candidates/${id}/(?:input|canonical)$`);
const source = new RegExp(`^${prefix}assets/${id}/sources/${id}/original$`);
const materialized = new RegExp(`^${prefix}assets/${id}/materialized/([a-f0-9]{64})/output$`);

function identityOf(key: string): FileIdentity | null {
  const [, candidateId] = candidate.exec(key) ?? [];
  if (candidateId) return { kind: 'candidate', candidateId };
  const [, assetId, sourceId] = source.exec(key) ?? [];
  if (assetId && sourceId) return { kind: 'source', assetId, sourceId };
  const [, owner, materializedId] = materialized.exec(key) ?? [];
  if (owner && materializedId) return { kind: 'materialized', assetId: owner, materializedId };
  return null;
}
const identify = (key: string) => ({ key, identity: identityOf(key) });

export const storedFilesLayer = (options: Options) =>
  Layer.effect(
    StoredFiles,
    Effect.gen(function* () {
      const client = yield* Effect.acquireRelease(
        Effect.sync(
          () =>
            new S3Client({
              endpoint: options.endpoint,
              region: options.region,
              forcePathStyle: true,
              credentials: {
                accessKeyId: options.accessKeyId,
                secretAccessKey: options.secretAccessKey,
              },
            })
        ),
        (client) => Effect.sync(() => client.destroy())
      );
      return {
        identify,
        list: (after) =>
          Effect.tryPromise({
            try: async (signal) => {
              const page = await client.send(
                new ListObjectsV2Command({
                  Bucket: options.bucket,
                  Prefix: prefix,
                  MaxKeys: options.pageSize ?? 1000,
                  ...(after === null ? {} : { StartAfter: after }),
                }),
                { abortSignal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]) }
              );
              const objects = page.Contents ?? [];
              const last = objects.at(-1)?.Key;
              return {
                // Asset accepts no empty file, so an empty object is a reclamation fence.
                files: objects.flatMap(({ Key, Size }) =>
                  Key && Size !== 0 ? [identify(Key)] : []
                ),
                next: page.IsTruncated && last ? last : null,
              };
            },
            catch: (cause) => new ReconciliationFailure({ operation: 'list-files', cause }),
          }).pipe(
            Effect.tapError((error) =>
              Effect.logError('Stored files could not be listed', { cause: error.cause })
            ),
            Effect.withSpan('asset.reconciliation.storage.list')
          ),
      };
    })
  );
