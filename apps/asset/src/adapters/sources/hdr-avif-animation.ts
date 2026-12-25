import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { readFile, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { Effect } from 'effect';
import {
  maxHdrSourcePixels,
  type SourceFacts,
  SourceFailure,
} from '../../capabilities/sources/index.js';
import {
  type ActiveNative,
  type AvifAnimation,
  animatedHdrPqAvifEncoding,
  avifRepetitionArg,
  avifTools,
  combineAlphaCoverage,
  decodedPngBytes,
  decodedSequenceFramePath,
  type HdrAvifEncoding,
  type HdrToolchain,
  stageBounded,
} from '../native/index.js';
import {
  buildCropLadderAttempts,
  estimateFullSequenceBytes,
  type PlannedAvifFrame,
  type ResolvedLadderAttempt,
  sampleCropPlan,
  sampleExceedsLimit,
} from './hdr-avif-crop-ladder.js';

class HdrAnimationError extends Error {
  readonly _tag = 'HdrAnimationError';
}

interface AnimatedOutputEncoding {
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

export function sequenceTooling(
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

export function stageAndReadSequence(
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

function createReservationTracker(reserveExtra: AnimatedHdrAvifRun['reserveExtra']) {
  const active = new Set<() => void>();
  const release = (handle: (() => void) | undefined) => {
    if (!handle) return;
    active.delete(handle);
    handle();
  };
  const reserve = (bytes: number): Effect.Effect<(() => void) | undefined, SourceFailure> => {
    if (!reserveExtra || bytes <= 0) return Effect.succeed(undefined);
    const claimed = reserveExtra(bytes);
    if (!claimed) return Effect.fail(capacityExceeded());
    active.add(claimed);
    return Effect.succeed(claimed);
  };
  const grow = (handle: () => void, overflow: number) =>
    reserve(overflow).pipe(
      Effect.map((extra) => () => {
        release(handle);
        release(extra);
      })
    );
  const adjust = (
    handle: (() => void) | undefined,
    estimate: number,
    actualSize: number
  ): Effect.Effect<(() => void) | undefined, SourceFailure> => {
    if (!handle || !reserveExtra) return Effect.succeed(handle);
    if (actualSize <= estimate) {
      release(handle);
      return reserve(actualSize);
    }
    return grow(handle, actualSize - estimate);
  };
  return {
    reserve,
    adjust,
    release,
    releaseAll: () => {
      for (const handle of active) handle();
      active.clear();
    },
  };
}

type ReservationTracker = ReturnType<typeof createReservationTracker>;

function decodeAllSequenceFrames(
  tools: ReturnType<typeof avifTools<SourceFailure>>,
  sourcePath: string,
  dir: string,
  source: HdrAvifEncoding,
  cleanupFiles: string[],
  tracker: ReservationTracker
) {
  return Effect.gen(function* () {
    const frameCount = source.info.frames;
    const decodedTemplate = join(dir, 'decoded.png');
    const decodedPaths = Array.from({ length: frameCount }, (_, index) =>
      decodedSequenceFramePath(decodedTemplate, index)
    );
    cleanupFiles.push(...decodedPaths);
    const estimate = decodedPngBytes(source.info.orientedWidth, source.info.orientedHeight);
    // The caller's upfront scratch reservation already covers one decoded frame (the last one).
    const handles: ((() => void) | undefined)[] = Array.from({ length: frameCount });
    for (let index = 0; index < frameCount - 1; index++)
      handles[index] = yield* tracker.reserve(estimate);
    yield* tools.decodeAllFrames(sourcePath, decodedTemplate);
    yield* Effect.promise(() => rm(sourcePath, { force: true }));
    for (let index = 0; index < frameCount - 1; index++) {
      const handle = handles[index];
      const path = decodedPaths[index];
      if (!handle || !path) continue;
      const size = (yield* Effect.tryPromise({ try: () => stat(path), catch: staging })).size;
      handles[index] = yield* tracker.adjust(handle, estimate, size);
    }
    return { decodedPaths, handles };
  });
}

function filterNeededFrames(
  run: AnimatedHdrAvifRun,
  tools: ReturnType<typeof avifTools<SourceFailure>>,
  source: HdrAvifEncoding,
  decodedPaths: readonly string[],
  decodedHandles: ((() => void) | undefined)[],
  neededIndices: ReadonlySet<number>,
  cleanupFiles: string[],
  tracker: ReservationTracker
) {
  return Effect.gen(function* () {
    const graph = run.graph(source);
    const threads = String(run.threads);
    const estimate = decodedPngBytes(run.width, run.height);
    const filteredPaths = new Map<number, string>();
    let firstFilteredClaimed = false;
    for (let index = 0; index < decodedPaths.length; index++) {
      const decodedPath = decodedPaths[index];
      if (!decodedPath) continue;
      if (!neededIndices.has(index)) {
        yield* Effect.promise(() => rm(decodedPath, { force: true }));
        tracker.release(decodedHandles[index]);
        decodedHandles[index] = undefined;
        continue;
      }
      const filteredPath = join(run.dir, `filtered-${index}.png`);
      cleanupFiles.push(filteredPath);
      const filteredHandle = firstFilteredClaimed ? yield* tracker.reserve(estimate) : undefined;
      firstFilteredClaimed = true;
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
        '1',
        '-threads',
        threads,
        '-f',
        'image2',
        '-update',
        '1',
        filteredPath,
      ]);
      yield* Effect.promise(() => rm(decodedPath, { force: true }));
      tracker.release(decodedHandles[index]);
      decodedHandles[index] = undefined;
      if (filteredHandle) {
        const size = (yield* Effect.tryPromise({ try: () => stat(filteredPath), catch: staging }))
          .size;
        yield* tracker.adjust(filteredHandle, estimate, size);
      }
      filteredPaths.set(index, filteredPath);
    }
    return filteredPaths;
  });
}

function encodeAvifPlan(
  tools: ReturnType<typeof avifTools<SourceFailure>>,
  target: AnimatedOutputEncoding,
  animation: AvifAnimation,
  filteredPaths: ReadonlyMap<number, string>,
  plan: readonly PlannedAvifFrame[],
  quality: number,
  alphaQuality: number,
  speed: number,
  outputPath: string
) {
  const frameArgs: string[] = [];
  for (const { index, duration } of plan) {
    const frame = filteredPaths.get(index);
    if (frame !== undefined) frameArgs.push('--duration', String(duration), frame);
  }
  return Effect.gen(function* () {
    yield* Effect.promise(() => rm(outputPath, { force: true }));
    yield* tools.avifenc([
      '-c',
      'aom',
      '-s',
      String(speed),
      '-q',
      String(quality),
      '--qalpha',
      String(alphaQuality),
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
    return (yield* Effect.tryPromise({ try: () => stat(outputPath), catch: staging })).size;
  });
}

function shouldSkipAttemptBySample(
  tools: ReturnType<typeof avifTools<SourceFailure>>,
  target: AnimatedOutputEncoding,
  animation: AvifAnimation,
  filteredPaths: ReadonlyMap<number, string>,
  attempt: ResolvedLadderAttempt,
  maxOutputBytes: number,
  outputPath: string
) {
  if (attempt.lowestPlan) return Effect.succeed(false);
  const sample = sampleCropPlan(attempt.plan);
  if (!sample) return Effect.succeed(false);
  return Effect.gen(function* () {
    yield* encodeAvifPlan(
      tools,
      target,
      animation,
      filteredPaths,
      sample.frames,
      attempt.quality,
      attempt.alphaQuality,
      attempt.speed,
      outputPath
    );
    const bytes = yield* Effect.tryPromise({ try: () => readFile(outputPath), catch: staging });
    yield* Effect.promise(() => rm(outputPath, { force: true }));
    const estimated = estimateFullSequenceBytes(
      bytes,
      sample.frames.length,
      sample.runLength,
      attempt.plan.length
    );
    return sampleExceedsLimit(estimated, maxOutputBytes);
  });
}

function runEncodeLadder(
  run: AnimatedHdrAvifRun,
  tools: ReturnType<typeof avifTools<SourceFailure>>,
  target: AnimatedOutputEncoding,
  animation: AvifAnimation,
  filteredPaths: ReadonlyMap<number, string>,
  attempts: readonly ResolvedLadderAttempt[],
  outputPath: string
) {
  return Effect.gen(function* () {
    for (const attempt of attempts) {
      if (
        run.sizeFit &&
        (yield* shouldSkipAttemptBySample(
          tools,
          target,
          animation,
          filteredPaths,
          attempt,
          run.maxOutputBytes,
          outputPath
        ))
      )
        continue;
      const size = yield* encodeAvifPlan(
        tools,
        target,
        animation,
        filteredPaths,
        attempt.plan,
        attempt.quality,
        attempt.alphaQuality,
        attempt.speed,
        outputPath
      );
      if (size <= run.maxOutputBytes) return { size, plan: attempt.plan };
      yield* Effect.promise(() => rm(outputPath, { force: true }));
    }
    return undefined;
  });
}

function scanPlanAlpha(
  tools: ReturnType<typeof avifTools<SourceFailure>>,
  sourceAlpha: HdrAvifEncoding['info']['alpha'],
  filteredPaths: ReadonlyMap<number, string>,
  plan: readonly PlannedAvifFrame[],
  targetBits: number
) {
  if (sourceAlpha === 'absent') return Effect.succeed('opaque' as const);
  return Effect.gen(function* () {
    let alpha: 'opaque' | 'binary' | 'fractional' = 'opaque';
    for (const { index } of plan) {
      const path = filteredPaths.get(index);
      if (!path) continue;
      alpha = combineAlphaCoverage(alpha, yield* tools.alphaCoverage(path, targetBits));
      if (alpha === 'fractional') return alpha;
    }
    return alpha;
  });
}

function deliveryAttempt(animation: AvifAnimation): readonly ResolvedLadderAttempt[] {
  return [
    {
      plan: animation.durations.map((duration, index) => ({ index, duration })),
      quality: 100,
      alphaQuality: 100,
      speed: 6,
      lowestPlan: true,
    },
  ];
}

export function transformAnimatedHdrAvif(run: AnimatedHdrAvifRun) {
  const { tools, persistent } = sequenceTooling(run);
  const sourcePath = join(run.dir, 'input.avif');
  const outputPath = join(run.dir, 'output');
  const cleanupFiles = [sourcePath];
  const tracker = createReservationTracker(run.reserveExtra);
  const cleanup = Effect.promise(async () => {
    await Promise.all(cleanupFiles.map((file) => rm(file, { force: true }).catch(() => undefined)));
    tracker.releaseAll();
  });

  return Effect.gen(function* () {
    const source = yield* stageAndReadSequence(sourcePath, run, tools, persistent);
    const attempts = run.sizeFit
      ? buildCropLadderAttempts(source.animation, run.maxOutputFrames)
      : deliveryAttempt(source.animation);
    if (attempts.length === 0) return { limitExceeded: true as const };

    const target = run.encoding ?? sourceEncoding(source);
    const neededIndices = new Set(
      attempts.flatMap((attempt) => attempt.plan.map((frame) => frame.index))
    );
    const { decodedPaths, handles } = yield* decodeAllSequenceFrames(
      tools,
      sourcePath,
      run.dir,
      source,
      cleanupFiles,
      tracker
    );
    const filteredPaths = yield* filterNeededFrames(
      run,
      tools,
      source,
      decodedPaths,
      handles,
      neededIndices,
      cleanupFiles,
      tracker
    );
    const fitted = yield* runEncodeLadder(
      run,
      tools,
      target,
      source.animation,
      filteredPaths,
      attempts,
      outputPath
    );
    if (!fitted) return { limitExceeded: true as const };

    const alpha = yield* scanPlanAlpha(
      tools,
      source.info.alpha,
      filteredPaths,
      fitted.plan,
      target.bits
    );
    const encoded = yield* tools.sequenceInfo(outputPath, false, fitted.plan.length);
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
