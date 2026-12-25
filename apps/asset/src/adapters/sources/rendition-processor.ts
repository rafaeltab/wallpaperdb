import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Cause, Clock, Effect, Exit, Layer, Semaphore } from 'effect';
import sharp from 'sharp';
import {
  animationWithinLimits,
  canonicalJson,
  type ConfiguredAnimationLimits,
  MaterializedBytes,
  processorQualification,
  qualifiedGainMapBaseJob,
  qualifiedHdrJobDepthBits,
  qualifiedHdrToSdrJob,
  qualifiedJobDepthBits,
  type PlannedRenditionJob,
  type RenditionProcessingJob,
  type RenditionProcessingResult,
  RenditionProcessor,
  resolveHdrCropAnimationLimits,
  resolveSourceOperations,
  SourceBytes,
  SourceFailure,
} from '../../capabilities/sources/index.js';
import {
  type ActiveNative,
  type HdrToolchain,
  NativeWork,
  nativeWorkerPath,
  openHdrToolchain,
  runNativeChild,
} from '../native/index.js';
import { gainMapBaseArgument } from './gain-map-base.js';
import { type HdrJobOutput, hdrAvifScratchBytes, processHdrAvif } from './hdr-avif.js';
import { parseOutcome, type WorkerOutcome } from './rendition-protocol.js';
import { renditionSession, type SessionJob } from './rendition-session.js';
import { stagedFile } from './staged-file.js';
import {
  createStagedByteBudget,
  type StagedByteBudget,
  type StagedByteReservation,
} from './storage-helpers.js';
import { persistentWorkerExits } from './worker-exits.js';

type ProcessedFacts = Extract<WorkerOutcome, { facts: unknown }>['facts'];
/** Output facts take at most 4 KiB plus nine bytes per frame delay: eight digits of a 24-bit
 * millisecond value and a separator. An output never has more frames than its Source. */
const maxStdoutBytes = (job: RenditionProcessingJob) =>
  4096 + 9 * (job.sourceFacts.animation?.frames ?? 1);
const failure = (operation: string) => (cause: unknown) => new SourceFailure({ operation, cause });
const workerFailure = (cause: unknown) => {
  const exit =
    cause instanceof Error && typeof cause.cause === 'object' && cause.cause !== null
      ? { code: Reflect.get(cause.cause, 'code'), aborted: Reflect.get(cause.cause, 'aborted') }
      : undefined;
  return new SourceFailure({
    operation: 'resize-rendition',
    cause,
    ...(exit && persistentWorkerExits.has(exit.code) && exit.aborted === false
      ? { persistent: true as const }
      : {}),
  });
};

interface Options {
  /** Complete per-request deadline spanning native slot wait, Source read and resize. */
  readonly timeoutMs: number;
  readonly maxStagedBytes?: number;
  readonly stagedBudget?: StagedByteBudget;
  /** Optional parent directory for bounded transient staging files (defaults to os.tmpdir()). */
  readonly stagingDir?: string;
  /** The pinned HDR toolchain bundle. Without the qualified build, HDR paths stay unqualified. */
  readonly hdrToolchainDir?: string;
  readonly hdrThreads?: number;
  readonly animationLimits?: ConfiguredAnimationLimits;
  /** Identifies the code of this build. Without it, no other process shares its output keys. */
  readonly renditionCode?: string;
}

/** Hashes a job with the code, libraries, tools and settings that decide what it encodes to. */
function outputKeys(options: Options, toolchain: HdrToolchain | undefined) {
  const processor = {
    code: options.renditionCode ?? randomUUID(),
    libraries: { ...sharp.versions },
    node: process.versions.node,
    machine: `${process.platform}-${process.arch}`,
    hdrToolchain: toolchain?.revision ?? null,
    hdrThreads: options.hdrThreads ?? 1,
  };
  return (job: PlannedRenditionJob) =>
    createHash('sha256').update(canonicalJson({ processor, job })).digest('hex');
}

/** The native path a job runs on, with the coded depth it writes. */
type JobPath =
  | { readonly kind: 'sdr'; readonly depthBits: 8 | 16 }
  | { readonly kind: 'gain-map-base' }
  | {
      readonly kind: 'hdr-avif';
      readonly output: HdrJobOutput;
      readonly toolchain: HdrToolchain;
    };

const sourceFormats: Readonly<Record<string, 'jpg' | 'png' | 'webp' | 'avif' | 'gif'>> = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
};
/** Stored inputs may also hold the AVIF and GIF encodings of a Materialized profile. */
const storedInputFormats: typeof sourceFormats = {
  ...sourceFormats,
  'image/avif': 'avif',
  'image/gif': 'gif',
};

/** The bytes the worker decodes: a stored input in place of its Source when the job names one. */
function decodedInput(job: RenditionProcessingJob) {
  const facts = job.input?.facts ?? job.sourceFacts;
  return {
    sourceFormat: (job.input ? storedInputFormats : sourceFormats)[facts.mimeType],
    sourceFrames: facts.animation?.frames ?? 1,
    sourceByteLength: facts.byteLength,
    sourceDigest: facts.digest,
    sourcePixels: facts.width * facts.height,
  };
}

function workerArgument(
  job: RenditionProcessingJob,
  depthBits: 8 | 16,
  dir: string,
  maxOutputBytes: number
) {
  return JSON.stringify({
    ...decodedInput(job),
    format: job.format,
    width: job.width,
    height: job.height,
    framing: job.framing,
    contentWidth: job.contentWidth,
    contentHeight: job.contentHeight,
    ...(job.padding !== undefined ? { padding: job.padding } : {}),
    gamut: job.gamut,
    gamutOperation: job.gamutOperation,
    alphaOperation: job.alphaOperation,
    depthBits,
    motion: job.motion,
    ...(job.storedProfile ? { profile: job.storedProfile } : {}),
    maxOutputBytes,
    inputPath: join(dir, 'input'),
    stagePath: join(dir, 'stage'),
    // libvips chooses its uncompressed native format from the extension.
    framesPath: join(dir, 'frames.v'),
    outputPath: join(dir, 'output'),
  });
}

function openStagedRendition(
  outputPath: string,
  facts: ProcessedFacts,
  removeDir: () => Promise<void>,
  activeStaged: Set<{ close: () => Promise<void> }>
): Extract<RenditionProcessingResult, { kind: 'processed' }> {
  const handle = {
    close: () => file.closeNow(),
  };
  const file = stagedFile(outputPath, async () => {
    await removeDir();
    activeStaged.delete(handle);
  });
  activeStaged.add(handle);
  return { kind: 'processed', facts, bytes: file.bytes, close: file.close, closed: file.closed };
}

/** Runs one SDR resize or conversion per isolated native child in the shared limiter: the
 * foreground lane serves requests, the background lane encodes stored output.
 * Bounded transient files live inside a per-request directory removed on close, limit rejection,
 * cancellation, deadline expiry, or service shutdown. */
export function renditionProcessorLayer(options: Options) {
  return Layer.effect(
    RenditionProcessor,
    Effect.gen(function* () {
      const native = yield* NativeWork;
      const storage = yield* SourceBytes;
      const materialized = yield* MaterializedBytes;
      const openInput = (job: RenditionProcessingJob, lifetimeMs: number) =>
        job.input
          ? materialized.read(job.assetId, job.input, lifetimeMs)
          : storage.read(job.sourceId, job.assetId, lifetimeMs);
      const workerPath = nativeWorkerPath('rendition-worker', import.meta.url);
      const hdrWebpWorkerPath = nativeWorkerPath('hdr-webp-worker', import.meta.url);
      const hdrStillWorkerPath = nativeWorkerPath('hdr-sdr-still-worker', import.meta.url);
      const gainMapBaseWorkerPath = nativeWorkerPath('gain-map-base-worker', import.meta.url);
      const hdrToolchain = yield* Effect.promise(() => openHdrToolchain(options.hdrToolchainDir));
      const hdrAnimation = resolveHdrCropAnimationLimits(options.animationLimits);
      const jobPath = (job: RenditionProcessingJob): JobPath | undefined => {
        const depthBits = qualifiedJobDepthBits(job);
        if (depthBits) return { kind: 'sdr', depthBits };
        if (qualifiedGainMapBaseJob(job)) return { kind: 'gain-map-base' };
        if (!hdrToolchain) return undefined;
        if (job.motion === 'animated' && !animationWithinLimits(job.sourceFacts, hdrAnimation))
          return undefined;
        const hdr = { kind: 'hdr-avif', toolchain: hdrToolchain } as const;
        const kept = qualifiedHdrJobDepthBits(job);
        if (kept) return { ...hdr, output: { format: 'avif', bits: kept, toSdr: false } };
        const mapped = qualifiedHdrToSdrJob(job);
        if (!mapped) return undefined;
        return { ...hdr, output: mapped.format === 'avif' ? { ...mapped, toSdr: true } : mapped };
      };
      const stagedBudget =
        options.stagedBudget ??
        createStagedByteBudget(options.maxStagedBytes ?? resolveSourceOperations().maxStagedBytes);
      const activeChildren = new Set<ActiveNative>();
      const activeStaged = new Set<{ close: () => Promise<void> }>();
      const stagedDirs = new Map<string, () => void>();
      let disposed = false;

      const removeDir = async (dir: string) => {
        const releaseBytes = stagedDirs.get(dir);
        if (releaseBytes) {
          stagedDirs.delete(dir);
          releaseBytes();
        }
        await rm(dir, { recursive: true, force: true }).catch(() => undefined);
      };

      yield* Effect.addFinalizer(() =>
        Effect.promise(async () => {
          disposed = true;
          const children = [...activeChildren];
          for (const child of children) child.kill();
          await Promise.allSettled(children.map((child) => child.exited));
          await Promise.allSettled([...activeStaged].map((entry) => entry.close()));
          await Promise.allSettled([...stagedDirs.keys()].map((dir) => removeDir(dir)));
        })
      );

      const shuttingDown = () =>
        new SourceFailure({
          operation: 'resize-rendition',
          cause: 'shutting-down',
          bound: 'shutdown',
        });
      const readExpired = () =>
        new SourceFailure({ operation: 'deliver', cause: 'read-expired', bound: 'deadline' });
      const stagedLimitExceeded = () =>
        new SourceFailure({
          operation: 'stage-rendition',
          cause: 'staged-bytes-limit',
          bound: 'capacity',
        });
      /** A child killed by shutdown fails like any other exit; attribute it to the shutdown. */
      const boundedByShutdown = (error: SourceFailure) =>
        disposed && !error.bound
          ? new SourceFailure({ operation: error.operation, cause: error.cause, bound: 'shutdown' })
          : error;
      /** HDR jobs also hold their intermediates' bytes for as long as they run. */
      const reserveScratch = (job: RenditionProcessingJob, path: JobPath) => {
        if (path.kind !== 'hdr-avif') return Effect.void;
        const scratch = stagedBudget.reserve(hdrAvifScratchBytes(job.sourceFacts, job));
        return scratch
          ? Effect.addFinalizer(() => Effect.sync(scratch))
          : Effect.fail(stagedLimitExceeded());
      };
      const runJobWorker = (
        job: RenditionProcessingJob,
        path: JobPath,
        dir: string,
        input: AsyncIterable<Uint8Array>,
        maxOutputBytes: number
      ): Effect.Effect<WorkerOutcome, SourceFailure> =>
        path.kind === 'hdr-avif'
          ? processHdrAvif({
              job,
              output: path.output,
              workers: { webp: hdrWebpWorkerPath, still: hdrStillWorkerPath },
              dir,
              input,
              maxOutputBytes,
              toolchain: path.toolchain,
              threads: options.hdrThreads ?? 1,
              active: activeChildren,
              reserveExtra: (bytes) => stagedBudget.reserve(bytes),
            })
          : runNativeChild({
              path: path.kind === 'sdr' ? workerPath : gainMapBaseWorkerPath,
              argument:
                path.kind === 'sdr'
                  ? workerArgument(job, path.depthBits, dir, maxOutputBytes)
                  : gainMapBaseArgument(job, dir, maxOutputBytes),
              input,
              maxStdoutBytes: maxStdoutBytes(job),
              parse: parseOutcome,
              onError: workerFailure,
              active: activeChildren,
            });
      const stagingDir = options.stagingDir ?? tmpdir();
      const openSession = renditionSession({
        workerPath,
        stagingDir,
        active: activeChildren,
        recordDir: (dir) => stagedDirs.set(dir, () => undefined),
        removeDir,
        parse: parseOutcome,
        onError: workerFailure,
        running: Effect.suspend(() => (disposed ? shuttingDown() : Effect.void)),
        isRunning: () => !disposed,
      });
      type Session = Effect.Success<typeof openSession>;
      /** Opens the input, unless the session may already hold it, and returns the job's worker run. */
      const openWork = (
        job: RenditionProcessingJob,
        path: JobPath,
        dir: string,
        source: SessionJob['source'],
        session: Session | undefined
      ) =>
        session && path.kind === 'sdr' && job.storedProfile && !job.input
          ? Effect.succeed((maxOutputBytes: number) =>
              session({
                job,
                argument: workerArgument(job, path.depthBits, dir, maxOutputBytes),
                dir,
                maxReplyBytes: maxStdoutBytes(job),
                source,
              })
            )
          : source.pipe(
              Effect.map(
                ({ bytes }) =>
                  (maxOutputBytes: number) =>
                    runJobWorker(job, path, dir, bytes, maxOutputBytes)
              )
            );
      const runInSlot = (
        job: RenditionProcessingJob,
        path: JobPath,
        session: Session | undefined,
        recordDir: (dir: string) => void,
        recordReservation: (reservation: StagedByteReservation) => void
      ) =>
        Effect.scoped(
          Effect.gen(function* () {
            if (disposed) return yield* shuttingDown();
            if (stagedBudget.usedBytes() >= stagedBudget.maxBytes)
              return yield* stagedLimitExceeded();
            const remainingReadMs = job.readExpiresAt - (yield* Clock.currentTimeMillis);
            if (remainingReadMs <= 0) return yield* readExpired();
            // Create and register the staging directory uninterruptibly so mkdtemp cannot leak.
            const dir = yield* Effect.uninterruptible(
              Effect.tryPromise({
                try: () => mkdtemp(join(stagingDir, 'wallpaperdb-rendition-')),
                catch: failure('stage-rendition'),
              }).pipe(Effect.tap((created) => Effect.sync(() => recordDir(created))))
            );
            if (disposed) return yield* shuttingDown();
            const source = Effect.acquireRelease(
              openInput(job, Math.min(options.timeoutMs, remainingReadMs)),
              (stream) => stream.close()
            );
            const work = yield* openWork(job, path, dir, source, session);
            if (disposed) return yield* shuttingDown();
            // Reserve upfront output capacity before launching the worker so concurrent transforms
            // never exceed stagedBudget.maxBytes on disk.
            const reservation = yield* Effect.sync(() => {
              const reserved = stagedBudget.reserveUpTo(job.maxOutputBytes);
              if (reserved) recordReservation(reserved);
              return reserved;
            });
            if (!reservation) return yield* stagedLimitExceeded();
            yield* reserveScratch(job, path);
            const outcome = yield* work(reservation.bytes);
            return { dir, outcome, reservation };
          })
        );

      const executeBounded = (
        job: RenditionProcessingJob,
        path: JobPath,
        session: Session | undefined,
        recordDir: (dir: string) => void,
        recordReservation: (reservation: StagedByteReservation) => void
      ) =>
        native
          .run(
            job.storedProfile ? 'background' : 'foreground',
            runInSlot(job, path, session, recordDir, recordReservation)
          )
          .pipe(
            Effect.catchTag('NativeCapacityExceeded', (cause) =>
              Effect.fail(
                new SourceFailure({
                  operation: 'resize-rendition',
                  cause,
                  bound: 'capacity',
                })
              )
            ),
            Effect.timeoutOrElse({
              duration: options.timeoutMs,
              orElse: () =>
                Effect.fail(
                  new SourceFailure({
                    operation: 'resize-rendition',
                    cause: 'timeout',
                    bound: 'deadline',
                  })
                ),
            })
          );

      const process = (
        job: RenditionProcessingJob,
        session?: Session
      ): Effect.Effect<RenditionProcessingResult, SourceFailure> =>
        Effect.uninterruptibleMask((restore) =>
          Effect.gen(function* () {
            const path = jobPath(job);
            if (!path)
              return yield* new SourceFailure({
                operation: 'unsupported-path',
                cause: job.path,
                persistent: true,
              });
            if (disposed) return yield* shuttingDown();
            if (stagedBudget.usedBytes() >= stagedBudget.maxBytes)
              return yield* stagedLimitExceeded();
            let createdDir: string | undefined;
            let upfrontReservation: StagedByteReservation | undefined;
            const recordDir = (dir: string) => {
              createdDir = dir;
              stagedDirs.set(dir, () => undefined);
            };
            const recordReservation = (reservation: StagedByteReservation) => {
              upfrontReservation = reservation;
            };
            const { dir, outcome, reservation } = yield* restore(
              executeBounded(job, path, session, recordDir, recordReservation)
            ).pipe(
              Effect.mapError(boundedByShutdown),
              Effect.onExit((exit) => {
                if (!Exit.isFailure(exit)) return Effect.void;
                upfrontReservation?.release();
                const dir = createdDir;
                return dir ? Effect.promise(() => removeDir(dir)) : Effect.void;
              })
            );
            const cleanupDir = Effect.promise(() => removeDir(dir));
            if ('limitExceeded' in outcome) {
              reservation.release();
              yield* cleanupDir;
              if (reservation.bytes < job.maxOutputBytes) return yield* stagedLimitExceeded();
              return {
                kind: 'output-limit-exceeded' as const,
              } satisfies RenditionProcessingResult;
            }
            if (disposed) {
              reservation.release();
              yield* cleanupDir;
              return yield* shuttingDown();
            }
            if (outcome.facts.byteLength > reservation.bytes) {
              reservation.release();
              yield* cleanupDir;
              return yield* stagedLimitExceeded();
            }
            reservation.shrink(outcome.facts.byteLength);
            stagedDirs.set(dir, reservation.release);
            return openStagedRendition(
              join(dir, 'output'),
              outcome.facts,
              () => removeDir(dir),
              activeStaged
            );
          })
        ).pipe(
          Effect.tapError((error) =>
            error.operation === 'read-original'
              ? Effect.void
              : Effect.logWarning(
                  'Rendition processing failed',
                  { sourceId: job.sourceId, operation: error.operation },
                  Cause.fail(error)
                )
          ),
          Effect.withSpan('asset.sources.resize-rendition')
        );

      return RenditionProcessor.of({
        outputKey: outputKeys(options, hdrToolchain),
        qualification: processorQualification(hdrToolchain !== undefined, options.animationLimits),
        process: (job) => process(job),
        forAsset: (assetId) =>
          Effect.gen(function* () {
            const session = yield* openSession;
            const turn = yield* Semaphore.make(1);
            return (job) =>
              turn.withPermits(1)(process(job, job.assetId === assetId ? session : undefined));
          }),
      });
    })
  );
}
