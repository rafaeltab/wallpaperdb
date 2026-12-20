import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import {
  S3Client,
  GetObjectCommand,
  HeadObjectCommand,
  PutObjectCommand,
} from '@aws-sdk/client-s3';
import { Context, Data, Effect, Layer } from 'effect';
import { stagedFile } from './staged-file.js';
import {
  createStagedByteBudget,
  parseMandatoryInspection,
  stageVerified,
  type StagedByteBudget,
} from './storage-helpers.js';
import {
  CleanupBytes,
  CleanupFailure,
  type CleanupWork,
} from '../../capabilities/cleanup/index.js';
import { observeCleanup } from '../telemetry/index.js';
import { NativeWork, nativeWorkerPath, runNativeChild } from '../native/index.js';
import {
  SourceBytes,
  MaterializedBytes,
  MandatoryInspection,
  initialInspectionTimeoutMs,
  isMaterializedId,
  SourceFailure,
  type MaterializedBytesPort,
  type SourceBytesPort,
  type MandatoryInspectionPort,
  resolveSourceOperations,
} from '../../capabilities/sources/index.js';

class SourceStorageError extends Data.TaggedError('SourceStorageError')<{
  readonly message: string;
}> {}
interface Options {
  readonly endpoint: string;
  readonly region: string;
  readonly accessKeyId: string;
  readonly secretAccessKey: string;
  readonly bucket: string;
  readonly reclamationTimeoutMs?: number;
  readonly transferTimeoutMs?: number;
  readonly maxConcurrentTransfers?: number;
  readonly maxStagedBytes?: number;
  readonly stagedBudget?: StagedByteBudget;
  readonly inspectionTimeoutMs?: number;
  readonly stagingDir?: string;
}
const candidateKey = (id: string) => `asset-layout-1/private/candidates/${id}/input`;
const sourceKey = (asset: string, source: string) =>
  `asset-layout-1/assets/${asset}/sources/${source}/original`;
function materializedKey(asset: string, materializedId: string) {
  if (!isMaterializedId(materializedId))
    throw new SourceStorageError({ message: 'Invalid Materialized identity' });
  return `asset-layout-1/assets/${asset}/materialized/${materializedId}/output`;
}

/** A failure caused by a deadline, capacity budget or shutdown, not by the stored bytes. */
class Bounded extends Error {
  constructor(
    readonly bound: 'deadline' | 'shutdown' | 'capacity',
    override readonly cause: unknown
  ) {
    super(bound);
  }
}
export function sourceStorageLayer(options: Options) {
  const operations = resolveSourceOperations(options);
  const stagedBudget = options.stagedBudget ?? createStagedByteBudget(operations.maxStagedBytes);
  const inspectionTimeoutMs = options.inspectionTimeoutMs ?? initialInspectionTimeoutMs;
  return Layer.effectContext(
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
      const native = yield* NativeWork;
      const streams = new Set<Readable>();
      let activeTransfers = 0;
      let closing = false;
      const claimTransfer = () => {
        if (activeTransfers >= operations.maxConcurrentTransfers)
          throw new Bounded('capacity', 'storage-transfer-limit');
        activeTransfers++;
        let released = false;
        return () => {
          if (released) return;
          released = true;
          activeTransfers--;
        };
      };
      const withTransfer = async <A>(work: () => Promise<A>) => {
        const release = claimTransfer();
        try {
          return await work();
        } finally {
          release();
        }
      };
      const withTransferDeadline = async <A>(
        signal: AbortSignal,
        work: (boundedSignal: AbortSignal) => Promise<A>
      ) =>
        withTransfer(async () => {
          const deadline = AbortSignal.timeout(operations.transferTimeoutMs);
          try {
            return await work(AbortSignal.any([signal, deadline]));
          } catch (cause) {
            if (closing) throw new Bounded('shutdown', cause);
            if (deadline.aborted) throw new Bounded('deadline', cause);
            throw cause;
          }
        });
      // Inspection children are scoped to their interrupted requests during shutdown.
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          closing = true;
          for (const stream of streams) stream.destroy();
        })
      );
      const run = <A>(operation: string, work: (signal: AbortSignal) => Promise<A>) =>
        Effect.tryPromise({
          try: work,
          catch: (cause) =>
            cause instanceof Bounded
              ? new SourceFailure({ operation, cause: cause.cause, bound: cause.bound })
              : new SourceFailure({ operation, cause }),
        }).pipe(
          Effect.tapError((error) =>
            Effect.logError('Source storage operation failed', { operation, cause: error.cause })
          ),
          Effect.withSpan(`asset.sources.storage.${operation}`)
        );
      async function immutablePut(
        key: string,
        bytes: Uint8Array,
        digest: string,
        signal: AbortSignal
      ) {
        if (createHash('sha256').update(bytes).digest('hex') !== digest)
          throw new SourceStorageError({ message: 'Digest mismatch' });
        try {
          await client.send(
            new PutObjectCommand({
              Bucket: options.bucket,
              Key: key,
              Body: bytes,
              IfNoneMatch: '*',
              Metadata: { sha256: digest },
              ContentLength: bytes.byteLength,
            }),
            { abortSignal: signal }
          );
        } catch (cause) {
          // Lost success and concurrent conditional writes reconcile against authoritative metadata.
          const head = await client
            .send(new HeadObjectCommand({ Bucket: options.bucket, Key: key }), {
              abortSignal: signal,
            })
            .catch(() => null);
          if (head?.Metadata?.sha256 !== digest || head.ContentLength !== bytes.byteLength)
            throw cause;
        }
      }
      async function get(key: string, signal: AbortSignal) {
        const object = await client.send(
          new GetObjectCommand({ Bucket: options.bucket, Key: key }),
          { abortSignal: signal }
        );
        if (!(object.Body instanceof Readable))
          throw new SourceStorageError({ message: 'Unavailable Source body' });
        const body = object.Body;
        if (object.Metadata?.reclaimed === 'true') {
          body.destroy();
          throw new SourceStorageError({ message: 'Reclaimed Source bytes' });
        }
        streams.add(body);
        body.once('close', () => streams.delete(body));
        return body;
      }
      const storage: SourceBytesPort = {
        put: (id, bytes, digest) =>
          run('put-candidate', (signal) =>
            withTransferDeadline(signal, (bounded) =>
              immutablePut(candidateKey(id), bytes, digest, bounded)
            )
          ),
        prepare: (candidateId, sourceId, assetId, facts) =>
          run('prepare-original', (signal) =>
            withTransferDeadline(signal, async (bounded) => {
              const body = await get(candidateKey(candidateId), bounded);
              const chunks: Buffer[] = [];
              let size = 0;
              try {
                for await (const chunk of body) {
                  size += chunk.length;
                  if (size > facts.byteLength)
                    throw new SourceStorageError({ message: 'Candidate size changed' });
                  chunks.push(Buffer.from(chunk));
                }
                const bytes = Buffer.concat(chunks);
                if (size !== facts.byteLength)
                  throw new SourceStorageError({ message: 'Candidate size changed' });
                await immutablePut(sourceKey(assetId, sourceId), bytes, facts.digest, bounded);
              } finally {
                body.destroy();
              }
            })
          ),
        read: (sourceId, assetId, lifetimeMs = operations.readLifetimeMs) =>
          run('read-original', async (signal) => {
            const release = claimTransfer();
            const deadline = Date.now() + lifetimeMs;
            let body: Readable;
            try {
              body = await get(
                sourceKey(assetId, sourceId),
                AbortSignal.any([signal, AbortSignal.timeout(lifetimeMs)])
              );
            } catch (cause) {
              release();
              throw cause;
            }
            const timer = setTimeout(
              () =>
                body.destroy(new SourceStorageError({ message: 'Source read lifetime elapsed' })),
              Math.max(1, deadline - Date.now())
            );
            timer.unref();
            body.on('error', () => undefined);
            const closed = new Promise<void>((resolve) => {
              body.once('close', () => {
                clearTimeout(timer);
                release();
                resolve();
              });
            });
            return {
              bytes: body,
              closed: Effect.promise(() => closed),
              close: () =>
                Effect.sync(() => {
                  body.destroy();
                  streams.delete(body);
                  release();
                }),
            };
          }),
      };
      const stagedDirs = new Map<string, () => void>();
      const removeStaged = async (dir: string) => {
        const releaseBytes = stagedDirs.get(dir);
        if (releaseBytes) {
          stagedDirs.delete(dir);
          releaseBytes();
        }
        await rm(dir, { recursive: true, force: true }).catch(() => undefined);
      };
      yield* Effect.addFinalizer(() =>
        Effect.promise(() => Promise.allSettled([...stagedDirs.keys()].map(removeStaged)))
      );
      const stagedBody = (dir: string) => stagedFile(join(dir, 'output'), () => removeStaged(dir));
      const materialized: MaterializedBytesPort = {
        put: (assetId, materializedId, bytes, digest) =>
          run('put-materialized', (signal) =>
            withTransferDeadline(signal, (bounded) =>
              immutablePut(materializedKey(assetId, materializedId), bytes, digest, bounded)
            )
          ),
        reclaim: (assetId, materializedId) =>
          run('reclaim-materialized', (signal) =>
            withTransfer(() =>
              fence(
                materializedKey(assetId, materializedId),
                AbortSignal.any([signal, AbortSignal.timeout(operations.reclamationTimeoutMs)])
              )
            )
          ),
        read: (assetId, rendition, lifetimeMs = operations.readLifetimeMs) =>
          run('read-materialized', async (signal) => {
            const key = materializedKey(assetId, rendition.materializedId);
            // Reserve synchronously before awaiting mkdtemp so concurrent reads cannot exceed maxStagedBytes.
            const releaseBytes = stagedBudget.reserve(rendition.facts.byteLength);
            if (!releaseBytes) throw new Bounded('capacity', 'staged-bytes-limit');
            let dir: string;
            try {
              dir = await mkdtemp(
                join(options.stagingDir ?? tmpdir(), 'wallpaperdb-materialized-')
              );
            } catch (cause) {
              releaseBytes();
              throw cause;
            }
            stagedDirs.set(dir, releaseBytes);
            const deadline = AbortSignal.timeout(
              Math.min(lifetimeMs, operations.transferTimeoutMs)
            );
            try {
              await withTransfer(async () => {
                const body = await get(key, AbortSignal.any([signal, deadline]));
                if (!(await stageVerified(body, join(dir, 'output'), rendition)))
                  throw new SourceStorageError({
                    message: 'Stored rendition bytes differ from their facts',
                  });
              });
            } catch (cause) {
              await removeStaged(dir);
              if (cause instanceof Bounded) throw cause;
              if (closing) throw new Bounded('shutdown', cause);
              if (deadline.aborted) throw new Bounded('deadline', cause);
              throw cause;
            }
            return stagedBody(dir);
          }),
      };
      const inspectionWorker = nativeWorkerPath('inspect-worker', import.meta.url);
      const inspection: MandatoryInspectionPort = {
        inspect: (id, policy) =>
          Effect.suspend(() => {
            const deadlineAt = Date.now() + inspectionTimeoutMs;
            return native
              .run(
                'foreground',
                Effect.uninterruptibleMask((restore) =>
                  Effect.gen(function* () {
                    const { admission } = policy;
                    // A WebP frame uses at least 24 encoded bytes (ANMF chunk and frame headers).
                    // Its 24-bit delay uses at most eight JSON digits plus a separator.
                    const timingBytes =
                      admission.squareSize === undefined
                        ? 0
                        : Math.floor(admission.maxBytes / 24) * 9;
                    const maxFactsBytes = 1024 + timingBytes;
                    const remainingMs = Math.max(1, deadlineAt - Date.now());
                    const opened = yield* restore(
                      run('open-candidate', async (signal) => {
                        const release = claimTransfer();
                        const deadline = AbortSignal.timeout(remainingMs);
                        try {
                          const body = await get(
                            candidateKey(id),
                            AbortSignal.any([signal, deadline])
                          );
                          body.once('close', release);
                          return { body, release };
                        } catch (cause) {
                          release();
                          if (closing) throw new Bounded('shutdown', cause);
                          if (deadline.aborted) throw new Bounded('deadline', cause);
                          throw cause;
                        }
                      })
                    );
                    return yield* restore(
                      runNativeChild({
                        path: inspectionWorker,
                        argument: JSON.stringify(admission),
                        input: opened.body,
                        maxStdoutBytes: maxFactsBytes,
                        parse: parseMandatoryInspection,
                        onError: (cause) =>
                          new SourceFailure({ operation: 'inspect-mandatory', cause }),
                      })
                    ).pipe(
                      Effect.ensuring(
                        Effect.sync(() => {
                          opened.body.destroy();
                          opened.release();
                        })
                      )
                    );
                  })
                )
              )
              .pipe(
                Effect.catchTag('NativeCapacityExceeded', (cause) =>
                  Effect.fail(
                    new SourceFailure({
                      operation: 'inspect-mandatory',
                      cause,
                      bound: 'capacity',
                    })
                  )
                ),
                Effect.timeoutOrElse({
                  duration: inspectionTimeoutMs,
                  orElse: () =>
                    Effect.fail(
                      new SourceFailure({
                        operation: 'inspect-mandatory',
                        cause: 'timeout',
                        bound: 'deadline',
                      })
                    ),
                }),
                Effect.tapError((error) =>
                  error.operation === 'open-candidate'
                    ? Effect.void
                    : Effect.logError('Source storage operation failed', {
                        operation: error.operation,
                        cause: error.cause,
                      })
                ),
                Effect.withSpan('asset.sources.storage.inspect-mandatory')
              );
          }),
      };
      // Atomic replacement leaves no gap for a delayed conditional writer.
      // Empty fences survive metadata purge because identities are never reused.
      async function fence(key: string, signal: AbortSignal) {
        try {
          await client.send(
            new PutObjectCommand({
              Bucket: options.bucket,
              Key: key,
              Body: new Uint8Array(),
              ContentLength: 0,
              Metadata: { reclaimed: 'true' },
            }),
            { abortSignal: signal }
          );
        } catch (cause) {
          const head = await client
            .send(new HeadObjectCommand({ Bucket: options.bucket, Key: key }), {
              abortSignal: signal,
            })
            .catch(() => null);
          if (head?.Metadata?.reclaimed !== 'true' || head.ContentLength !== 0) throw cause;
        }
      }
      const reclamation = (
        operation: string,
        keys: readonly string[],
        work: CleanupWork | undefined,
        span: string,
        extra?: Readonly<Record<string, number>>
      ) => {
        const fenced = run(operation, async (signal) => {
          for (const key of keys)
            await withTransfer(() =>
              fence(
                key,
                AbortSignal.any([signal, AbortSignal.timeout(operations.reclamationTimeoutMs)])
              )
            );
        }).pipe(
          Effect.mapError(
            (error) => new CleanupFailure({ operation: error.operation, cause: error.cause })
          )
        );
        return work
          ? observeCleanup(span, work, fenced.pipe(Effect.as('reclaimed')), extra).pipe(
              Effect.asVoid
            )
          : fenced;
      };
      return Context.make(SourceBytes, storage).pipe(
        Context.add(MaterializedBytes, materialized),
        Context.add(MandatoryInspection, inspection),
        Context.add(CleanupBytes, {
          reclaim: (target, work) =>
            reclamation(
              'reclaim',
              target.kind === 'candidate'
                ? [
                    candidateKey(target.candidateId),
                    `asset-layout-1/private/candidates/${target.candidateId}/canonical`,
                  ]
                : [sourceKey(target.assetId, target.sourceId)],
              work,
              'asset.cleanup.reclaim-bytes'
            ),
          reclaimMaterialized: (assetId, materializedIds, work) =>
            materializedIds.every(isMaterializedId)
              ? reclamation(
                  'reclaim-materialized',
                  materializedIds.map((id) => materializedKey(assetId, id)),
                  work,
                  'asset.cleanup.reclaim-materialized-bytes',
                  { 'cleanup.materialized_count': materializedIds.length }
                )
              : Effect.fail(
                  new CleanupFailure({
                    operation: 'reclaim-materialized',
                    cause: new SourceStorageError({ message: 'Invalid Materialized identity' }),
                  })
                ),
        })
      );
    })
  );
}
