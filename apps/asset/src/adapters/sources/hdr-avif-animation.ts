import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { readFile, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { Effect } from 'effect';
import { z } from 'zod';
import {
  maxHdrSourcePixels,
  type SourceFacts,
  SourceFailure,
} from '../../capabilities/sources/index.js';
import { createWebpAnimationWriter, gamma22SrgbProfile } from '../image/index.js';
import {
  type ActiveNative,
  type AvifAnimation,
  animatedHdrPqAvifEncoding,
  avifRepetitionArg,
  avifTools,
  combineAlphaCoverage,
  decodedPngBytes,
  durationsToDelaysMs,
  type HdrAvifEncoding,
  type HdrToolchain,
  runNativeChild,
  stageBounded,
} from '../native/index.js';

class HdrAnimationError extends Error {
  readonly _tag = 'HdrAnimationError';
}

export interface AnimatedOutputEncoding {
  readonly bits: 8 | 10 | 12;
  readonly cicp: string;
  readonly fullRange: boolean;
  readonly clli?: string;
}

export interface AnimatedHdrAvifRun {
  readonly operation: string;
  readonly dir: string;
  readonly input: AsyncIterable<Uint8Array>;
  readonly expected: Pick<SourceFacts, 'byteLength' | 'digest' | 'width' | 'height' | 'animation'>;
  readonly width: number;
  readonly height: number;
  readonly maxOutputBytes: number;
  readonly toolchain: HdrToolchain;
  readonly threads: number;
  readonly active: Set<ActiveNative>;
  readonly accepts: (encoding: HdrAvifEncoding) => boolean;
  readonly graph: (encoding: HdrAvifEncoding) => string;
  readonly encoding?: AnimatedOutputEncoding;
  readonly sizeFit?: boolean;
  readonly maxOutputFrames?: number;
  readonly reserveExtra?: (bytes: number) => (() => void) | null;
}

export interface AnimatedHdrWebpRun
  extends Omit<AnimatedHdrAvifRun, 'encoding' | 'sizeFit' | 'maxOutputFrames' | 'reserveExtra'> {
  readonly worker: string;
}

interface QualityAttempt {
  readonly quality: number;
  readonly alphaQuality: number;
  readonly stride: number;
}

const losslessAttempt: QualityAttempt = { quality: 100, alphaQuality: 100, stride: 1 };

function sizeFitAttempts(frameCount: number, maxFrames?: number): readonly QualityAttempt[] {
  const maxAllowed = maxFrames ?? frameCount;
  if (maxAllowed < 2) return [];
  const attempts: QualityAttempt[] = [];
  if (frameCount <= maxAllowed) {
    attempts.push(
      losslessAttempt,
      { quality: 90, alphaQuality: 95, stride: 1 },
      { quality: 75, alphaQuality: 90, stride: 1 },
      { quality: 60, alphaQuality: 85, stride: 1 }
    );
  }
  const minStride = Math.max(2, Math.ceil(frameCount / maxAllowed));
  const maxStride = Math.min(frameCount - 1, minStride + 6);
  for (
    let stride = minStride;
    stride <= maxStride && Math.ceil(frameCount / stride) >= 2;
    stride++
  ) {
    attempts.push({ quality: 80, alphaQuality: 90, stride });
    attempts.push({ quality: 60, alphaQuality: 85, stride });
  }
  return attempts;
}

function thinSequenceFrames<T>(
  frames: readonly T[],
  durations: readonly number[],
  stride: number
): { readonly frames: readonly T[]; readonly durations: readonly number[] } {
  const keptFrames: T[] = [];
  const keptDurations: number[] = [];
  for (let index = 0; index < frames.length; index += stride) {
    const frame = frames[index];
    if (frame === undefined) break;
    let combined = 0;
    const end = Math.min(frames.length, index + stride);
    for (let cursor = index; cursor < end; cursor++) combined += durations[cursor] ?? 0;
    keptFrames.push(frame);
    keptDurations.push(combined);
  }
  return { frames: keptFrames, durations: keptDurations };
}

const sourceEncoding = ({ info, bits }: HdrAvifEncoding): AnimatedOutputEncoding => ({
  bits,
  cicp: `${info.primaries}/${info.transfer}/${info.matrix}`,
  fullRange: info.fullRange,
  ...(info.clli ? { clli: info.clli } : {}),
});

const signaling = (target: AnimatedOutputEncoding) => [
  target.fullRange ? 'full' : 'limited',
  ...(target.clli ? ['--clli', target.clli] : []),
];

const staging = (cause: unknown) => new SourceFailure({ operation: 'stage-rendition', cause });
const capacityExceeded = () =>
  new SourceFailure({
    operation: 'stage-rendition',
    cause: 'staged-bytes-limit',
    bound: 'capacity',
  });

async function digestFile(path: string, signal: AbortSignal) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path, { signal })) hash.update(chunk);
  return hash.digest('hex');
}

function plannedSequence(
  info: ReturnType<typeof animatedHdrPqAvifEncoding>,
  run: Pick<AnimatedHdrAvifRun, 'expected' | 'accepts'>
): (HdrAvifEncoding & { readonly animation: AvifAnimation }) | undefined {
  const expected = run.expected;
  const animation = info?.info.animation;
  if (!info || !animation || !expected.animation) return undefined;
  const matches =
    info.info.orientedWidth === expected.width &&
    info.info.orientedHeight === expected.height &&
    info.info.frames === expected.animation.frames &&
    animation.loop === expected.animation.loop &&
    run.accepts(info);
  return matches ? { ...info, animation } : undefined;
}

function sequenceTooling(
  run: Pick<AnimatedHdrAvifRun, 'operation' | 'toolchain' | 'threads' | 'active'>
) {
  const failed = (cause: unknown) => new SourceFailure({ operation: run.operation, cause });
  const persistent = (cause: unknown) =>
    new SourceFailure({ operation: run.operation, cause, persistent: true });
  const tools = avifTools({
    toolchain: run.toolchain,
    threads: run.threads,
    maxPixels: maxHdrSourcePixels,
    active: run.active,
    onError: (cause, rejected) => (rejected ? persistent(cause) : failed(cause)),
  });
  return { tools, failed, persistent };
}

function stageAndReadSequence(
  sourcePath: string,
  run: Pick<AnimatedHdrAvifRun, 'input' | 'expected' | 'accepts'>,
  tools: ReturnType<typeof avifTools<SourceFailure>>,
  persistent: (cause: unknown) => SourceFailure
) {
  return Effect.gen(function* () {
    const { byteLength, digest } = run.expected;
    const staged = yield* Effect.tryPromise({
      try: (signal) => stageBounded(run.input, sourcePath, byteLength, signal),
      catch: staging,
    });
    if (staged.byteLength !== byteLength || staged.digest !== digest)
      return yield* persistent(new HdrAnimationError('Input bytes differ from their facts'));
    const header = animatedHdrPqAvifEncoding(yield* tools.info(sourcePath, true));
    if (!header || !run.expected.animation || header.info.frames !== run.expected.animation.frames)
      return yield* persistent(new HdrAnimationError('Input is not an animated PQ AVIF'));
    const full = yield* tools.sequenceInfo(sourcePath, true, header.info.frames);
    const verified = plannedSequence(animatedHdrPqAvifEncoding(full), run);
    if (!verified) return yield* persistent(new HdrAnimationError('Sequence facts do not match'));
    return verified;
  });
}

function filterOneFrame(
  tools: ReturnType<typeof avifTools<SourceFailure>>,
  sourcePath: string,
  index: number,
  decodedPath: string,
  filteredPath: string,
  graph: string,
  threads: string,
  compressionLevel: '0' | '1'
) {
  return Effect.gen(function* () {
    yield* tools.decodeFrame(sourcePath, index, decodedPath);
    yield* tools.ffmpeg([
      '-filter_complex_threads',
      threads,
      '-i',
      decodedPath,
      '-filter_complex',
      graph,
      '-map',
      '[out]',
      '-frames:v',
      '1',
      '-map_metadata',
      '-1',
      '-compression_level',
      compressionLevel,
      '-threads',
      threads,
      '-f',
      'image2',
      '-update',
      '1',
      filteredPath,
    ]);
    yield* Effect.promise(() => rm(decodedPath, { force: true }));
  });
}

function encodeAvifAttempt(
  tools: ReturnType<typeof avifTools<SourceFailure>>,
  target: AnimatedOutputEncoding,
  animation: AvifAnimation,
  framePaths: readonly string[],
  attempt: QualityAttempt,
  outputPath: string
) {
  const thinned =
    attempt.stride > 1
      ? thinSequenceFrames(framePaths, animation.durations, attempt.stride)
      : { frames: framePaths, durations: animation.durations };
  if (!durationsToDelaysMs(thinned.durations, animation.timescale))
    return Effect.succeed(undefined);
  const frameArgs: string[] = [];
  for (let index = 0; index < thinned.frames.length; index++) {
    const frame = thinned.frames[index];
    const duration = thinned.durations[index];
    if (frame !== undefined && duration !== undefined)
      frameArgs.push('--duration', String(duration), frame);
  }
  return Effect.gen(function* () {
    yield* Effect.promise(() => rm(outputPath, { force: true }));
    yield* tools.avifenc([
      '-c',
      'aom',
      '-s',
      '6',
      '-q',
      String(attempt.quality),
      '--qalpha',
      String(attempt.alphaQuality),
      '-y',
      '444',
      '-d',
      String(target.bits),
      '--cicp',
      target.cicp,
      '-r',
      ...signaling(target),
      '--timescale',
      String(animation.timescale),
      '--repetition-count',
      avifRepetitionArg(animation.loop),
      '--ignore-exif',
      '--ignore-xmp',
      '--ignore-profile',
      ...frameArgs,
      outputPath,
    ]);
    const size = (yield* Effect.tryPromise({ try: () => stat(outputPath), catch: staging })).size;
    return { size, frames: thinned.frames.length };
  });
}

function adjustFrameReservation(
  reserveExtra: (bytes: number) => (() => void) | null,
  releases: (() => void)[],
  reserved: () => void,
  estimate: number,
  actualSize: number
) {
  if (actualSize <= estimate) {
    releases.pop();
    reserved();
    const actual = reserveExtra(actualSize);
    if (actual) releases.push(actual);
    return Effect.void;
  }
  const extra = reserveExtra(actualSize - estimate);
  if (!extra) return Effect.fail(capacityExceeded());
  releases.push(extra);
  return Effect.void;
}

function claimFrameSpace(
  index: number,
  reserveExtra: AnimatedHdrAvifRun['reserveExtra'],
  estimate: number,
  releases: (() => void)[]
): Effect.Effect<(() => void) | undefined, SourceFailure> {
  if (index === 0 || !reserveExtra) return Effect.succeed(undefined);
  const claimed = reserveExtra(estimate);
  if (!claimed) return Effect.fail(capacityExceeded());
  releases.push(claimed);
  return Effect.succeed(claimed);
}

function filterAllFrames(
  run: AnimatedHdrAvifRun,
  tools: ReturnType<typeof avifTools<SourceFailure>>,
  source: HdrAvifEncoding & { readonly animation: AvifAnimation },
  targetBits: number,
  sourcePath: string,
  decodedPath: string,
  cleanupFiles: string[],
  releases: (() => void)[]
) {
  return Effect.gen(function* () {
    const graph = run.graph(source);
    const threads = String(run.threads);
    const estimate = decodedPngBytes(run.width, run.height);
    const framePaths: string[] = [];
    let alpha: 'opaque' | 'binary' | 'fractional' = 'opaque';
    for (let index = 0; index < source.info.frames; index++) {
      const filteredPath = join(run.dir, `filtered-${index}.png`);
      const reserved = yield* claimFrameSpace(index, run.reserveExtra, estimate, releases);
      cleanupFiles.push(filteredPath);
      yield* filterOneFrame(
        tools,
        sourcePath,
        index,
        decodedPath,
        filteredPath,
        graph,
        threads,
        '1'
      );
      if (reserved && run.reserveExtra) {
        const size = (yield* Effect.tryPromise({ try: () => stat(filteredPath), catch: staging }))
          .size;
        yield* adjustFrameReservation(run.reserveExtra, releases, reserved, estimate, size);
      }
      if (source.info.alpha !== 'absent' && alpha !== 'fractional') {
        const frameAlpha = yield* tools.alphaCoverage(filteredPath, targetBits);
        alpha = combineAlphaCoverage(alpha, frameAlpha);
      }
      framePaths.push(filteredPath);
    }
    return { framePaths, alpha };
  });
}

export function transformAnimatedHdrAvif(run: AnimatedHdrAvifRun) {
  const { tools, persistent } = sequenceTooling(run);
  const sourcePath = join(run.dir, 'input.avif');
  const decodedPath = join(run.dir, 'decoded.png');
  const outputPath = join(run.dir, 'output');
  const cleanupFiles = [sourcePath, decodedPath];
  const releases: (() => void)[] = [];
  const cleanup = Effect.promise(async () => {
    await Promise.all(cleanupFiles.map((file) => rm(file, { force: true }).catch(() => undefined)));
    for (const release of releases) release();
  });

  return Effect.gen(function* () {
    const source = yield* stageAndReadSequence(sourcePath, run, tools, persistent);
    const target = run.encoding ?? sourceEncoding(source);
    const { framePaths, alpha } = yield* filterAllFrames(
      run,
      tools,
      source,
      target.bits,
      sourcePath,
      decodedPath,
      cleanupFiles,
      releases
    );
    const attempts = run.sizeFit
      ? sizeFitAttempts(framePaths.length, run.maxOutputFrames)
      : [losslessAttempt];
    let fitted: { readonly size: number; readonly frames: number } | undefined;
    for (const attempt of attempts) {
      const outcome = yield* encodeAvifAttempt(
        tools,
        target,
        source.animation,
        framePaths,
        attempt,
        outputPath
      );
      if (outcome && outcome.size <= run.maxOutputBytes) {
        fitted = outcome;
        break;
      }
    }
    if (fitted === undefined) return { limitExceeded: true as const };
    const encoded = yield* tools.sequenceInfo(outputPath, false, fitted.frames);
    if (!encoded?.animation)
      return yield* persistent(new HdrAnimationError('Output facts unreadable'));
    const outputDigest = yield* Effect.tryPromise({
      try: (signal) => digestFile(outputPath, signal),
      catch: staging,
    });
    return {
      source,
      encoded,
      animation: encoded.animation,
      byteLength: fitted.size,
      digest: outputDigest,
      alpha,
      output: outputPath,
    };
  }).pipe(Effect.ensuring(cleanup));
}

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
  return Effect.gen(function* () {
    yield* filterOneFrame(
      tools,
      paths.source,
      index,
      paths.decoded,
      paths.filtered,
      graph,
      String(run.threads),
      '0'
    );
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
