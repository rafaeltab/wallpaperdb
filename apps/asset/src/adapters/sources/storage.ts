import { createHash } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import {
  S3Client,
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  PutObjectCommand,
} from '@aws-sdk/client-s3';
import { Context, Data, Effect, Layer } from 'effect';
import { z } from 'zod';
import { stagedFile } from './staged-file.js';
import {
  CleanupBytes,
  CleanupFailure,
  type CleanupWork,
} from '../../capabilities/cleanup/index.js';
import { observeCleanup } from '../telemetry/index.js';
import { NativeWork, nativeChild, nativeWorkerPath } from '../native/index.js';
import {
  SourceBytes,
  MaterializedBytes,
  MandatoryInspection,
  isMaterializedId,
  SourceFailure,
  type MaterializedBytesPort,
  type MaterializedRendition,
  type SourceBytesPort,
  type SourceFacts,
  type MandatoryInspectionPort,
  resolveSourceOperations,
} from '../../capabilities/sources/index.js';

class SourceStorageError extends Data.TaggedError('SourceStorageError')<{
  readonly message: string;
}> {}
const factsSchema = z.object({
  model: z.string(),
  mimeType: z.string(),
  width: z.number().int().positive(),
  height: z.number().int().positive(),
  digest: z.string().regex(/^[a-f0-9]{64}$/),
  byteLength: z.number().int().positive(),
  hasAlpha: z.boolean().optional(),
  orientation: z.number().int().min(1).max(8).optional(),
  animation: z
    .object({
      frames: z.number().int().min(2),
      loop: z.number().int().min(0).max(65535),
      delaysMs: z.array(z.number().int().min(0).max(16777215)),
    })
    .optional(),
});
interface Options {
  readonly endpoint: string;
  readonly region: string;
  readonly accessKeyId: string;
  readonly secretAccessKey: string;
  readonly bucket: string;
  readonly reclamationTimeoutMs?: number;
  /** Parent directory for verified Materialized byte staging (defaults to os.tmpdir()). */
  readonly stagingDir?: string;
}
const candidateKey = (id: string) => `asset-layout-1/private/candidates/${id}/input`;
const sourceKey = (asset: string, source: string) =>
  `asset-layout-1/assets/${asset}/sources/${source}/original`;
/** The object changed since it was inspected. */
const preconditionFailed = (cause: unknown) => Object(cause).$metadata?.httpStatusCode === 412;
function materializedKey(asset: string, materializedId: string) {
  if (!isMaterializedId(materializedId))
    throw new SourceStorageError({ message: 'Invalid Materialized identity' });
  return `asset-layout-1/assets/${asset}/materialized/${materializedId}/output`;
}

class Oversized extends Error {}
/** A failure caused by the read's deadline or the adapter's shutdown, not by the stored bytes. */
class Bounded extends Error {
  constructor(
    readonly bound: 'deadline' | 'shutdown',
    override readonly cause: unknown
  ) {
    super(bound);
  }
}
/** Copies at most the expected bytes to `path` and reports whether length and digest match. */
async function stageVerified(body: Readable, path: string, expected: MaterializedRendition) {
  const hash = createHash('sha256');
  let length = 0;
  const verify = new Transform({
    transform(chunk: Buffer, _encoding, done) {
      length += chunk.length;
      if (length > expected.facts.byteLength) return done(new Oversized());
      hash.update(chunk);
      done(null, chunk);
    },
  });
  try {
    await pipeline(body, verify, createWriteStream(path, { flags: 'wx' }));
  } catch (cause) {
    if (cause instanceof Oversized) return false;
    throw cause;
  }
  return length === expected.facts.byteLength && hash.digest('hex') === expected.facts.digest;
}
export function sourceStorageLayer(options: Options) {
  const operations = resolveSourceOperations(options);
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
      let closing = false;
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
          run('put-candidate', (signal) => immutablePut(candidateKey(id), bytes, digest, signal)),
        prepare: (candidateId, sourceId, assetId, facts) =>
          run('prepare-original', async (signal) => {
            const body = await get(candidateKey(candidateId), signal);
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
              await immutablePut(sourceKey(assetId, sourceId), bytes, facts.digest, signal);
            } finally {
              body.destroy();
            }
          }),
        read: (sourceId, assetId, lifetimeMs = operations.readLifetimeMs) =>
          run('read-original', async (signal) => {
            const deadline = Date.now() + lifetimeMs;
            const body = await get(
              sourceKey(assetId, sourceId),
              AbortSignal.any([signal, AbortSignal.timeout(lifetimeMs)])
            );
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
                }),
            };
          }),
      };
      const stagedDirs = new Set<string>();
      const removeStaged = async (dir: string) => {
        await rm(dir, { recursive: true, force: true }).catch(() => undefined);
        stagedDirs.delete(dir);
      };
      yield* Effect.addFinalizer(() =>
        Effect.promise(() => Promise.allSettled([...stagedDirs].map(removeStaged)))
      );
      const stagedBody = (dir: string) => stagedFile(join(dir, 'output'), () => removeStaged(dir));
      const materialized: MaterializedBytesPort = {
        put: (assetId, materializedId, bytes, digest) =>
          run('put-materialized', (signal) =>
            immutablePut(materializedKey(assetId, materializedId), bytes, digest, signal)
          ),
        reclaim: (assetId, materializedId) =>
          run('reclaim-materialized', (signal) =>
            fence(
              materializedKey(assetId, materializedId),
              AbortSignal.any([signal, AbortSignal.timeout(operations.reclamationTimeoutMs)])
            )
          ),
        discard: (assetId, materializedId) =>
          run('discard-materialized', async (signal) => {
            const key = materializedKey(assetId, materializedId);
            const bounded = AbortSignal.any([
              signal,
              AbortSignal.timeout(operations.reclamationTimeoutMs),
            ]);
            const head = await client
              .send(new HeadObjectCommand({ Bucket: options.bucket, Key: key }), {
                abortSignal: bounded,
              })
              .catch((cause: { name?: string }) => {
                if (cause?.name === 'NotFound') return null;
                throw cause;
              });
            if (!head?.ETag || head.Metadata?.reclaimed === 'true') return;
            // Only the inspected output goes: a fence written since then stays.
            await client
              .send(
                new DeleteObjectCommand({ Bucket: options.bucket, Key: key, IfMatch: head.ETag }),
                { abortSignal: bounded }
              )
              .catch((cause: unknown) => {
                if (!preconditionFailed(cause)) throw cause;
              });
          }),
        read: (assetId, rendition, lifetimeMs = operations.readLifetimeMs) =>
          run('read-materialized', async (signal) => {
            const key = materializedKey(assetId, rendition.materializedId);
            const dir = await mkdtemp(
              join(options.stagingDir ?? tmpdir(), 'wallpaperdb-materialized-')
            );
            stagedDirs.add(dir);
            const deadline = AbortSignal.timeout(lifetimeMs);
            try {
              const body = await get(key, AbortSignal.any([signal, deadline]));
              if (!(await stageVerified(body, join(dir, 'output'), rendition)))
                throw new SourceStorageError({
                  message: 'Stored rendition bytes differ from their facts',
                });
            } catch (cause) {
              await removeStaged(dir);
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
          native.run(
            'foreground',
            Effect.scoped(
              Effect.gen(function* () {
                const { admission } = policy;
                // A WebP frame uses at least 24 encoded bytes (ANMF chunk and frame headers).
                // Its 24-bit delay uses at most eight JSON digits plus a separator.
                const timingBytes =
                  admission.squareSize === undefined ? 0 : Math.floor(admission.maxBytes / 24) * 9;
                const maxFactsBytes = 1024 + timingBytes;
                const body = yield* Effect.acquireRelease(
                  run('open-candidate', (signal) => get(candidateKey(id), signal)),
                  (body) => Effect.sync(() => body.destroy())
                );
                // This admission-only worker is killed and reaped on cancellation/shutdown.
                const child = yield* nativeChild(inspectionWorker, JSON.stringify(admission));
                return yield* run('inspect-mandatory', async (signal) => {
                  const abort = () => {
                    body.destroy();
                    child.kill();
                  };
                  signal.addEventListener('abort', abort, { once: true });
                  if (signal.aborted) abort();
                  const output: Buffer[] = [];
                  let size = 0;
                  child.process.stdout.on('data', (chunk: Buffer) => {
                    size += chunk.length;
                    if (size > maxFactsBytes) child.kill();
                    else output.push(chunk);
                  });
                  try {
                    const [, code] = await Promise.all([
                      pipeline(body, child.process.stdin),
                      child.exited,
                    ]);
                    if (size > maxFactsBytes)
                      throw new SourceStorageError({
                        message: 'Inspection facts exceeded output budget',
                      });
                    if (code !== 0 || signal.aborted)
                      throw new SourceStorageError({ message: 'Inspection interrupted' });
                    const parsed: unknown = JSON.parse(Buffer.concat(output).toString('utf8'));
                    const rejected = z
                      .object({
                        rejected: z.enum([
                          'unsupported-source-model',
                          'encoded-size-limit',
                          'noncanonical-picture',
                          'geometry-limit',
                          'invalid-image',
                        ]),
                      })
                      .safeParse(parsed);
                    if (rejected.success)
                      return { kind: 'rejected' as const, reason: rejected.data.rejected };
                    const facts: SourceFacts = factsSchema.parse(parsed);
                    return { kind: 'verified' as const, facts };
                  } finally {
                    signal.removeEventListener('abort', abort);
                  }
                });
              })
            )
          ),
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
            await fence(
              key,
              AbortSignal.any([signal, AbortSignal.timeout(operations.reclamationTimeoutMs)])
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
