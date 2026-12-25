import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Readable } from 'node:stream';
import { HeadObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { Context, Effect, Exit, Layer } from 'effect';
import {
  CleanupBytes,
  CleanupFailure,
  type CleanupWork,
} from '../../capabilities/cleanup/index.js';
import {
  initialInspectionTimeoutMs,
  isMaterializedId,
  MandatoryInspection,
  type MandatoryInspectionPort,
  MaterializedBytes,
  type MaterializedBytesPort,
  type RenditionLimits,
  resolveSourceOperations,
  SourceBytes,
  type SourceBytesPort,
  SourceFailure,
  TemporaryPictureBytes,
  type TemporaryPictureBytesPort,
} from '../../capabilities/sources/index.js';
import { NativeWork, nativeWorkerPath, runNativeChild } from '../native/index.js';
import { observeCleanup, observeSourceStorage } from '../telemetry/index.js';
import { download } from './download.js';
import { hdrAvifInspection } from './hdr-inspection.js';
import { objectReads } from './object-reads.js';
import { stagedFile } from './staged-file.js';
import {
  absent,
  Bounded,
  bounded,
  candidateKey,
  createStagedByteBudget,
  createTransferBudget,
  cropKey,
  materializedKey,
  maxMandatoryFactsBytes,
  parseMandatoryInspection,
  reclaimedBytes,
  SourceStorageError,
  type StagedByteBudget,
  sourceKey,
  stageVerified,
} from './storage-helpers.js';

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
  readonly hdrToolchainDir?: string;
  readonly animationLimits?: Pick<RenditionLimits, 'maxAnimationFrames' | 'maxAnimationPixels'>;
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
      const transfers = createTransferBudget(operations.maxConcurrentTransfers);
      const { claim: claimTransfer, run: withTransfer } = transfers;
      let closing = false;
      const wrapBounded = (deadline: AbortSignal, cause: unknown): never => {
        if (cause instanceof Bounded) throw cause;
        if (closing) throw bounded('shutdown', cause);
        if (deadline.aborted) throw bounded('deadline', cause);
        throw cause;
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
            return wrapBounded(deadline, cause);
          }
        });
      // Inspection children are scoped to interrupted requests during shutdown.
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          closing = true;
          for (const stream of streams) stream.destroy();
        })
      );
      const run = <A>(operation: string, work: (signal: AbortSignal) => Promise<A>) =>
        observeSourceStorage(
          operation,
          Effect.tryPromise({
            try: work,
            catch: (cause) =>
              cause instanceof Bounded
                ? new SourceFailure({ operation, cause: cause.cause, bound: cause.bound })
                : new SourceFailure({ operation, cause, ...absent(cause) }),
          }).pipe(
            Effect.tapError((error) =>
              Effect.logError('Source storage operation failed', { operation, cause: error.cause })
            ),
            Effect.withSpan(`asset.sources.storage.${operation}`)
          )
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
          // Reconcile lost success and concurrent conditional writes against metadata.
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
        const { body, reclaimed } = await download(client, options.bucket, key, signal);
        if (signal.aborted) {
          body.destroy();
          throw new SourceStorageError({ message: 'Storage read interrupted' });
        }
        if (reclaimed) {
          body.destroy();
          throw new SourceStorageError({ message: reclaimedBytes });
        }
        streams.add(body);
        body.once('close', () => streams.delete(body));
        return body;
      }
      const openObject = objectReads({ claim: claimTransfer, get });
      const storage: SourceBytesPort = {
        put: (id, bytes, digest) =>
          run('put-candidate', (signal) =>
            withTransferDeadline(signal, (bounded) =>
              immutablePut(candidateKey(id), bytes, digest, bounded)
            )
          ),
        prepare: (candidateId, sourceId, assetId, facts, part = 'input') =>
          run('prepare-original', (signal) =>
            withTransferDeadline(signal, async (bounded) => {
              const key = part === 'crop' ? cropKey(candidateId) : candidateKey(candidateId);
              const body = await get(key, bounded);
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
          run('read-original', (signal) =>
            openObject(sourceKey(assetId, sourceId), lifetimeMs, signal)
          ),
      };
      const temporary: TemporaryPictureBytesPort = {
        read: (candidateId) =>
          run('read-temporary', (signal) =>
            openObject(candidateKey(candidateId), operations.readLifetimeMs, signal)
          ),
        putCrop: (candidateId, bytes, digest) =>
          run('put-crop', (signal) =>
            withTransferDeadline(signal, (bounded) =>
              immutablePut(cropKey(candidateId), bytes, digest, bounded)
            )
          ),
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
          Effect.uninterruptibleMask((restore) =>
            Effect.gen(function* () {
              let stagedDir: string | undefined;
              let releaseBytes: (() => void) | undefined;
              const cleanupOnFailure = Effect.promise(async () => {
                if (stagedDir) await removeStaged(stagedDir);
                else releaseBytes?.();
              });
              const dir = yield* restore(
                run('read-materialized', async (signal) => {
                  const key = materializedKey(assetId, rendition.materializedId);
                  // Reserve synchronously before mkdtemp so concurrent reads stay bounded.
                  const reserved = stagedBudget.reserve(rendition.facts.byteLength);
                  if (!reserved) throw bounded('capacity', 'staged-bytes-limit');
                  releaseBytes = reserved;
                  const created = await mkdtemp(
                    join(options.stagingDir ?? tmpdir(), 'wallpaperdb-materialized-')
                  );
                  if (signal.aborted) {
                    await rm(created, { recursive: true, force: true }).catch(() => undefined);
                    throw bounded('shutdown', signal.reason);
                  }
                  stagedDirs.set(created, reserved);
                  stagedDir = created;
                  const deadline = AbortSignal.timeout(
                    Math.min(lifetimeMs, operations.transferTimeoutMs)
                  );
                  const sig = AbortSignal.any([signal, deadline]);
                  try {
                    await withTransfer(async () => {
                      const body = await get(key, sig);
                      if (!(await stageVerified(body, join(created, 'output'), rendition, sig)))
                        throw new SourceStorageError({
                          message: 'Stored rendition bytes differ from their facts',
                        });
                    });
                  } catch (cause) {
                    await removeStaged(created);
                    return wrapBounded(deadline, cause);
                  }
                  if (signal.aborted) {
                    await removeStaged(created);
                    throw bounded('shutdown', signal.reason);
                  }
                  return created;
                })
              ).pipe(
                Effect.onExit((exit) => (Exit.isFailure(exit) ? cleanupOnFailure : Effect.void))
              );
              return stagedBody(dir);
            })
          ),
      };
      const inspectionWorker = nativeWorkerPath('inspect-worker', import.meta.url);
      const inspectAvif = yield* hdrAvifInspection({
        ...options,
        stagedBudget,
        claim: claimTransfer,
      });
      const inspection: MandatoryInspectionPort = {
        inspect: (id, policy, inspectOptions) =>
          Effect.suspend(() => {
            const deadlineAt = Date.now() + inspectionTimeoutMs;
            let arrived = false;
            const open = async (signal: AbortSignal) => {
              arrived = false;
              const body = await get(candidateKey(id), signal);
              return body.once('end', () => {
                arrived = true;
              });
            };
            return native
              .run(
                'foreground',
                Effect.uninterruptibleMask((restore) =>
                  Effect.gen(function* () {
                    const { admission } = policy;
                    let opened: { body: Readable; release: () => void } | undefined;
                    const closeOpened = Effect.sync(() => {
                      opened?.body.destroy();
                      opened?.release();
                    });
                    return yield* Effect.gen(function* () {
                      const remainingMs = Math.max(1, deadlineAt - Date.now());
                      const candidate = yield* restore(
                        run('open-candidate', async (signal) => {
                          const release = claimTransfer();
                          const deadline = AbortSignal.timeout(remainingMs);
                          try {
                            const body = await open(AbortSignal.any([signal, deadline]));
                            body.once('close', release);
                            opened = { body, release };
                            return opened;
                          } catch (cause) {
                            release();
                            return wrapBounded(deadline, cause);
                          }
                        })
                      );
                      const inspected = yield* restore(
                        runNativeChild({
                          path: inspectionWorker,
                          argument: JSON.stringify(admission),
                          input: candidate.body,
                          maxStdoutBytes: maxMandatoryFactsBytes(admission),
                          parse: parseMandatoryInspection,
                          onError: (cause) =>
                            new SourceFailure({ operation: 'inspect-mandatory', cause }),
                        })
                      );
                      if (inspected.kind !== 'avif') return inspected;
                      yield* closeOpened;
                      return yield* restore(
                        inspectAvif(admission, open, inspectOptions?.animationLimits)
                      );
                    }).pipe(Effect.ensuring(closeOpened));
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
                        // Until all bytes arrived, the wait was for a slot or for storage.
                        bound: arrived ? 'deadline' : 'capacity',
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
      // Atomic replacement prevents delayed writes; empty fences outlive metadata purge.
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
        Context.add(TemporaryPictureBytes, temporary),
        Context.add(MaterializedBytes, materialized),
        Context.add(MandatoryInspection, inspection),
        Context.add(CleanupBytes, {
          reclaim: (target, work) =>
            reclamation(
              'reclaim',
              target.kind === 'candidate'
                ? [candidateKey(target.candidateId), cropKey(target.candidateId)]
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
