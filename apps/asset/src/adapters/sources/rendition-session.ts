import { link, mkdtemp, readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { Cause, Effect, Exit, Scope } from 'effect';
import { type RenditionProcessingJob, SourceFailure } from '../../capabilities/sources/index.js';
import {
  type ActiveNative,
  type NativeSession,
  nativeSession,
  stageBounded,
} from '../native/index.js';

interface SessionOptions<Outcome> {
  readonly workerPath: string;
  readonly stagingDir: string;
  readonly active: Set<ActiveNative>;
  readonly recordDir: (dir: string) => void;
  readonly removeDir: (dir: string) => Promise<void>;
  readonly parse: (reply: Buffer) => Outcome;
  readonly onError: (cause: unknown) => SourceFailure;
  /** Fails once the service is shutting down, when no further worker may start. */
  readonly running: Effect.Effect<void, SourceFailure>;
  readonly isRunning: () => boolean;
}

export interface SessionJob {
  readonly job: RenditionProcessingJob;
  readonly argument: string;
  readonly dir: string;
  readonly maxReplyBytes: number;
  /** Opens the Source bytes; read only when no worker holds them. */
  readonly source: Effect.Effect<
    { readonly bytes: AsyncIterable<Uint8Array> },
    SourceFailure,
    Scope.Scope
  >;
}

interface HeldWorker<Outcome> {
  readonly sourceId: string;
  readonly digest: string;
  readonly byteLength: number;
  readonly scope: Scope.Closeable;
  readonly input: string;
  readonly native: NativeSession<Outcome, SourceFailure>;
}

const matchesHeld = <Outcome>(worker: HeldWorker<Outcome>, job: RenditionProcessingJob) =>
  worker.sourceId === job.sourceId &&
  worker.digest === job.sourceFacts.digest &&
  worker.byteLength === job.sourceFacts.byteLength &&
  worker.native.alive();

/** One worker and one staged Source for consecutive jobs. A job that fails, is cancelled or
 * exceeds its limit ends both, so the next one starts as if it were alone. A failure in a worker
 * that already served another job says nothing about this one, which then runs again in a new
 * worker within the same deadline. The worker is idle between jobs, so it holds no native slot then. */
export const renditionSession = <Outcome extends object>(options: SessionOptions<Outcome>) =>
  Effect.gen(function* () {
    let held: HeldWorker<Outcome> | undefined;
    let closed = false;
    const canKeep = () => !closed && options.isRunning();
    const active = Effect.suspend(() =>
      closed
        ? new SourceFailure({ operation: 'resize-rendition', cause: 'session-closed' })
        : options.running
    );
    const release = Effect.suspend(() => {
      const worker = held;
      held = undefined;
      return worker ? Scope.close(worker.scope, Exit.void) : Effect.void;
      // An interrupted close would skip the finalizers it had not reached.
    }).pipe(Effect.uninterruptible);
    yield* Effect.addFinalizer(() =>
      Effect.suspend(() => {
        closed = true;
        return release;
      }).pipe(Effect.uninterruptible)
    );

    const stage = ({ job, source }: SessionJob, path: string) =>
      Effect.scoped(
        Effect.gen(function* () {
          const { bytes } = yield* source;
          const { byteLength, digest } = job.sourceFacts;
          const staged = yield* Effect.tryPromise({
            try: (signal) => stageBounded(bytes, path, byteLength, signal),
            catch: options.onError,
          });
          if (staged.byteLength !== byteLength || staged.digest !== digest)
            return yield* new SourceFailure({
              operation: 'resize-rendition',
              cause: 'mismatched-bytes',
              persistent: true,
            });
        })
      );

    const start = Effect.fnUntraced(function* (request: SessionJob) {
      yield* active;
      const dir = yield* Effect.acquireRelease(
        Effect.tryPromise({
          try: () => mkdtemp(join(options.stagingDir, 'wallpaperdb-rendition-')),
          catch: options.onError,
        }).pipe(Effect.tap((created) => Effect.sync(() => options.recordDir(created)))),
        (created) => Effect.promise(() => options.removeDir(created))
      );
      const native = yield* nativeSession({ ...options, path: options.workerPath });
      yield* active;
      const input = join(dir, 'source');
      // A dead worker ends the read, so slow storage cannot hold the slot after it.
      yield* Effect.raceFirst(stage(request, input), native.ended);
      return { input, native };
    });

    const render = ({ native, input }: HeldWorker<Outcome>, request: SessionJob) =>
      Effect.tryPromise({
        try: () => link(input, join(request.dir, 'input')),
        catch: options.onError,
      }).pipe(Effect.andThen(native.run(request.argument, request.maxReplyBytes)));

    /** Removes what a failed attempt left in the job's directory. */
    const clear = (dir: string) =>
      Effect.tryPromise({
        try: async () => {
          for (const name of await readdir(dir)) await rm(join(dir, name), { force: true });
        },
        catch: options.onError,
      });

    return (request: SessionJob): Effect.Effect<Outcome, SourceFailure> =>
      Effect.gen(function* () {
        yield* active;
        if (held && matchesHeld(held, request.job)) {
          const reused = yield* Effect.exit(render(held, request));
          if (Exit.isSuccess(reused)) return reused.value;
          if (Cause.hasInterrupts(reused.cause)) return yield* Effect.failCause(reused.cause);
          yield* active;
          yield* Effect.logWarning(
            'Reused rendition worker failed; rendering again in a new one',
            { sourceId: request.job.sourceId },
            reused.cause
          );
          yield* clear(request.dir);
        }
        yield* release;
        yield* active;
        const scope = yield* Scope.make();
        // Recorded as it starts, so no interruption or scope close can leave a worker behind.
        const started = yield* start(request).pipe(
          Effect.map((parts) => ({
            sourceId: request.job.sourceId,
            digest: request.job.sourceFacts.digest,
            byteLength: request.job.sourceFacts.byteLength,
            scope,
            ...parts,
          })),
          Scope.provide(scope),
          Effect.onExit((exit) =>
            Exit.isFailure(exit) || !canKeep()
              ? Scope.close(scope, exit)
              : Effect.sync(() => {
                  held = exit.value;
                })
          )
        );
        yield* active;
        if (!started.native.alive()) return yield* started.native.ended;
        return yield* render(started, request);
      }).pipe(
        Effect.onExit((exit) =>
          Exit.isSuccess(exit) && !('limitExceeded' in exit.value) && canKeep()
            ? Effect.void
            : release
        )
      );
  });
