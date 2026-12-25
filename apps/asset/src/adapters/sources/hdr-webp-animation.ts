import { readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { Effect } from 'effect';
import { z } from 'zod';
import { SourceFailure } from '../../capabilities/sources/index.js';
import { createWebpAnimationWriter, gamma22SrgbProfile } from '../image/index.js';
import {
  type AvifAnimation,
  type avifTools,
  combineAlphaCoverage,
  type HdrAvifEncoding,
  runNativeChild,
} from '../native/index.js';
import {
  type AnimatedHdrAvifRun,
  sequenceTooling,
  stageAndReadSequence,
} from './hdr-avif-animation.js';

interface AnimatedHdrWebpRun
  extends Omit<AnimatedHdrAvifRun, 'encoding' | 'sizeFit' | 'maxOutputFrames' | 'reserveExtra'> {
  readonly worker: string;
}

const staging = (cause: unknown) => new SourceFailure({ operation: 'stage-rendition', cause });

const rawStillOutcome = z.union([
  z.object({ limitExceeded: z.literal(true) }).strict(),
  z
    .object({
      width: z.number().int().positive(),
      height: z.number().int().positive(),
      alpha: z.boolean(),
      byteLength: z.number().int().positive(),
    })
    .strict(),
]);

const verifiedAnimationOutcome = z.union([
  z.object({ limitExceeded: z.literal(true) }).strict(),
  z
    .object({
      width: z.number().int().positive(),
      height: z.number().int().positive(),
      alpha: z.boolean(),
      byteLength: z.number().int().positive(),
      digest: z.string().regex(/^[a-f0-9]{64}$/),
      animation: z
        .object({
          frames: z.number().int().min(2),
          loop: z.number().int().min(0).max(65535),
          delaysMs: z.array(z.number().int().min(0).max(16777215)),
        })
        .strict(),
    })
    .strict(),
]);

interface WebpPaths {
  readonly source: string;
  readonly decoded: string;
  readonly filtered: string;
  readonly still: string;
  readonly output: string;
}

function encodeWebpFrame(
  run: AnimatedHdrWebpRun,
  tools: ReturnType<typeof avifTools<SourceFailure>>,
  failed: (cause: unknown) => SourceFailure,
  paths: WebpPaths,
  index: number,
  graph: string,
  hasAlpha: boolean,
  needAlpha: boolean,
  maxFrameBytes: number
) {
  const threads = String(run.threads);
  return Effect.gen(function* () {
    yield* tools.decodeFrame(paths.source, index, paths.decoded);
    yield* tools.ffmpeg([
      '-filter_complex_threads',
      threads,
      '-i',
      paths.decoded,
      '-filter_complex',
      graph,
      '-map',
      '[out]',
      '-frames:v',
      '1',
      '-map_metadata',
      '-1',
      '-compression_level',
      '0',
      '-threads',
      threads,
      '-f',
      'image2',
      '-update',
      '1',
      paths.filtered,
    ]);
    yield* Effect.promise(() => rm(paths.decoded, { force: true }));
    const frameAlpha =
      hasAlpha && needAlpha ? yield* tools.alphaCoverage(paths.filtered, 8) : ('opaque' as const);
    yield* Effect.promise(() => rm(paths.still, { force: true }));
    const still = yield* runNativeChild({
      path: run.worker,
      argument: JSON.stringify({
        mode: 'raw-still',
        inputPath: paths.filtered,
        outputPath: paths.still,
        maxOutputBytes: maxFrameBytes,
      }),
      input: (async function* () {})(),
      maxStdoutBytes: 1024,
      parse: (stdout) => rawStillOutcome.parse(JSON.parse(stdout.toString('utf8'))),
      onError: failed,
      active: run.active,
    });
    yield* Effect.promise(() => rm(paths.filtered, { force: true }));
    if ('limitExceeded' in still) return { limitExceeded: true as const };
    const bytes = yield* Effect.tryPromise({ try: () => readFile(paths.still), catch: staging });
    yield* Effect.promise(() => rm(paths.still, { force: true }));
    return { limitExceeded: false as const, bytes, frameAlpha };
  });
}

function writeAnimatedWebpFrames(
  run: AnimatedHdrWebpRun,
  tools: ReturnType<typeof avifTools<SourceFailure>>,
  failed: (cause: unknown) => SourceFailure,
  source: HdrAvifEncoding & { readonly animation: AvifAnimation },
  paths: WebpPaths
) {
  return Effect.scoped(
    Effect.gen(function* () {
      const writer = yield* Effect.acquireRelease(
        Effect.tryPromise({
          try: () =>
            createWebpAnimationWriter(paths.output, {
              width: run.width,
              height: run.height,
              loop: source.animation.loop,
              icc: gamma22SrgbProfile(),
            }),
          catch: staging,
        }),
        (handle) => Effect.promise(() => handle.close().catch(() => undefined))
      );
      const graph = run.graph(source);
      const hasAlpha = source.info.alpha !== 'absent';
      let alpha: 'opaque' | 'binary' | 'fractional' = 'opaque';
      let writtenBytes = 0;
      for (let index = 0; index < source.info.frames; index++) {
        const remaining = run.maxOutputBytes - writtenBytes;
        if (remaining <= 0) return { limitExceeded: true as const };
        const frame = yield* encodeWebpFrame(
          run,
          tools,
          failed,
          paths,
          index,
          graph,
          hasAlpha,
          alpha !== 'fractional',
          remaining
        );
        if (frame.limitExceeded || writtenBytes + frame.bytes.length > run.maxOutputBytes)
          return { limitExceeded: true as const };
        if (hasAlpha && alpha !== 'fractional')
          alpha = combineAlphaCoverage(alpha, frame.frameAlpha);
        writtenBytes += frame.bytes.length;
        const delayMs = source.animation.delaysMs[index] ?? 100;
        yield* Effect.tryPromise({ try: () => writer.add(frame.bytes, delayMs), catch: staging });
      }
      return { limitExceeded: false as const, alpha };
    })
  );
}

/** Streams one decoded and filtered frame at a time so disk scratch stays O(1). */
export function transformAnimatedHdrAvifToWebp(run: AnimatedHdrWebpRun) {
  const { tools, failed, persistent } = sequenceTooling(run);
  const paths = {
    source: join(run.dir, 'input.avif'),
    decoded: join(run.dir, 'decoded.png'),
    filtered: join(run.dir, 'filtered.png'),
    still: join(run.dir, 'frame.webp'),
    output: join(run.dir, 'output'),
  };
  const cleanup = Effect.promise(() =>
    Promise.all(
      [paths.source, paths.decoded, paths.filtered, paths.still].map((p) => rm(p, { force: true }))
    )
  );

  return Effect.gen(function* () {
    const source = yield* stageAndReadSequence(paths.source, run, tools, persistent);
    const assembled = yield* writeAnimatedWebpFrames(run, tools, failed, source, paths);
    if (assembled.limitExceeded) return { limitExceeded: true as const };
    const verified = yield* runNativeChild({
      path: run.worker,
      argument: JSON.stringify({
        mode: 'verify-animation',
        outputPath: paths.output,
        maxOutputBytes: run.maxOutputBytes,
      }),
      input: (async function* () {})(),
      maxStdoutBytes: Math.max(131072, 4096 + 9 * source.info.frames),
      parse: (stdout) => verifiedAnimationOutcome.parse(JSON.parse(stdout.toString('utf8'))),
      onError: failed,
      active: run.active,
    });
    if ('limitExceeded' in verified) return { limitExceeded: true as const };
    return { written: verified, alpha: verified.alpha ? assembled.alpha : ('opaque' as const) };
  }).pipe(Effect.ensuring(cleanup));
}
