import {
  decodePictureGif,
  encodePictureAnimation,
  pictureAnimationFrameBytes,
  pictureAnimationHeaderBytes,
  pictureAnimationFramePlan,
  type PictureEncodedFrame,
  type PictureGifStep,
  type PictureDimensions,
} from '../index';
import { withoutPictureMetadata } from './webp';
import { yieldPictureWork } from './yield';
import type { PictureJob, PictureJobResult } from './protocol';
import {
  pictureGifSourceByteLimit,
  type PictureDecodedLimits,
  type PictureEncodingPolicy,
} from '../contract';

import {
  pictureCanvas as canvas,
  pictureCanvasContext as context,
  encodePictureCanvas as encode,
  type PictureCanvas,
} from './canvas';

type GifAttempt =
  | { kind: 'fitted'; result: Extract<PictureJobResult, { ok: true }> }
  | { kind: 'oversized'; durations: number[] };

function decodedFrameCapacity({ output }: PictureEncodingPolicy, limits: PictureDecodedLimits) {
  return Math.floor(limits.maxDecodedBytes / (output.width * output.height * 4));
}

/** Frames the browser can hold and Asset can display. */
function outputFrameCapacity(policy: PictureEncodingPolicy, limits: PictureDecodedLimits) {
  return Math.min(decodedFrameCapacity(policy, limits), policy.animation.maxFrames);
}

class OutputFrameLimitError extends Error {
  constructor(policy: PictureEncodingPolicy, limits: PictureDecodedLimits) {
    super(
      decodedFrameCapacity(policy, limits) <= policy.animation.maxFrames
        ? 'This GIF exceeds the decoded byte limit.'
        : `This animation has more than ${policy.animation.maxFrames.toLocaleString()} frames, so it cannot be displayed. Choose a shorter animation.`
    );
  }
}

async function gifFrameDurations(
  bytes: Uint8Array,
  limits: PictureDecodedLimits,
  signal: AbortSignal,
  offscreen: boolean,
  maximumFrames: number,
  limitError: OutputFrameLimitError
) {
  const decoder = decodePictureGif(bytes, limits);
  const durations: number[] = [];
  try {
    let step = decoder.next();
    while (!step.done) {
      await yieldPictureWork(signal, offscreen);
      if (step.value.kind === 'frame') {
        if (durations.length === maximumFrames) throw limitError;
        durations.push(step.value.duration);
      }
      step = decoder.next();
    }
    return durations;
  } finally {
    decoder.return({ loop: 1, frameCount: 0, animated: false });
  }
}

async function encodeGifResult(
  job: Extract<PictureJob, { action: 'process' }>,
  output: PictureCanvas,
  frames: PictureEncodedFrame[],
  { animated, loop }: { animated: boolean; loop: number },
  quality: number | undefined,
  signal: AbortSignal
): Promise<Blob> {
  let blob: Blob;
  if (!animated) {
    const staticFrame =
      quality === job.policy.encoding.staticQuality
        ? new Blob([new Uint8Array(frames[0].bytes)], { type: 'image/webp' })
        : await encode(output, 'image/webp', job.policy.encoding.staticQuality / 100);
    signal.throwIfAborted();
    if (staticFrame.type !== 'image/webp')
      throw new Error('This browser cannot encode WebP pictures. Try another browser.');
    blob = await withoutPictureMetadata(staticFrame);
  } else {
    blob = new Blob(
      encodePictureAnimation(frames, job.policy.output, loop, Number.MAX_SAFE_INTEGER),
      {
        type: 'image/webp',
      }
    );
  }
  return blob;
}

async function gifPictureAttempt(
  job: Extract<PictureJob, { action: 'process' }>,
  signal: AbortSignal,
  offscreen: boolean,
  bytes: Uint8Array,
  limits: PictureDecodedLimits,
  quality?: number,
  plan?: ReadonlyMap<number, number>
): Promise<GifAttempt> {
  const decoder = decodePictureGif(
    bytes,
    limits,
    (width, height) => (width * height + job.policy.output.width * job.policy.output.height) * 4
  );
  let source: PictureCanvas | undefined;
  let output: PictureCanvas | undefined;
  let sourceContext: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D | null = null;
  let outputContext: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D | null = null;
  async function renderFrame(value: Extract<PictureGifStep, { kind: 'frame' }>) {
    if (!source || !output || !sourceContext || !outputContext)
      throw new Error('Invalid GIF canvas.');
    const rows = Math.max(1, Math.floor(16384 / value.width));
    for (let y = 0; y < value.height; y += rows) {
      await yieldPictureWork(signal, offscreen);
      const height = Math.min(rows, value.height - y);
      const pixels = new Uint8ClampedArray(
        value.pixels.buffer,
        value.pixels.byteOffset + y * value.width * 4,
        height * value.width * 4
      );
      sourceContext.putImageData(new ImageData(pixels, value.width, height), 0, y);
    }
    outputContext.clearRect(0, 0, output.width, output.height);
    const crop = job.crop;
    for (let y = 0; y < output.height; y += 64) {
      await yieldPictureWork(signal, offscreen);
      const rows = Math.min(64, output.height - y);
      outputContext.drawImage(
        source,
        crop.x,
        crop.y + (crop.size * y) / output.height,
        crop.size,
        (crop.size * rows) / output.height,
        0,
        y,
        output.width,
        rows
      );
    }
    return output;
  }
  const capacity = outputFrameCapacity(job.policy, limits);
  const frames: PictureEncodedFrame[] = [];
  const durations: number[] = [];
  let encodedBytes = 0;
  let plannedFrames = 0;
  let animationBytes = pictureAnimationHeaderBytes;

  function initializeCanvases(value: Extract<PictureGifStep, { kind: 'size' }>) {
    source = canvas(value.width, value.height, offscreen);
    output = canvas(job.policy.output.width, job.policy.output.height, offscreen);
    sourceContext = context(source);
    outputContext = context(output);
    if (!sourceContext || !outputContext) throw new Error('Unable to create the picture canvas.');
    outputContext.imageSmoothingQuality = 'high';
  }

  /** A single frame may still become a static picture, which has no animation overhead. */
  function animationIsOversized() {
    return frames.length > 1 && animationBytes > job.policy.maxOutputBytes;
  }

  async function retainFrame(value: Extract<PictureGifStep, { kind: 'frame' }>, duration: number) {
    plannedFrames++;
    if (plannedFrames > 1 && plannedFrames > capacity)
      throw new OutputFrameLimitError(job.policy, limits);
    if (animationIsOversized()) return;
    const frameCanvas = await renderFrame(value);
    signal.throwIfAborted();
    const blob = await encode(
      frameCanvas,
      'image/webp',
      quality === undefined ? undefined : quality / 100
    );
    signal.throwIfAborted();
    if (blob.type !== 'image/webp')
      throw new Error('This browser cannot encode WebP pictures. Try another browser.');
    const retainedLimit = Math.max(
      limits.maxDecodedBytes,
      job.policy.maxOutputBytes,
      job.policy.output.width * job.policy.output.height * 4
    );
    if (blob.size > retainedLimit - encodedBytes)
      throw new Error('This GIF exceeds the decoded byte limit.');
    encodedBytes += blob.size;
    const frame = new Uint8Array(await blob.arrayBuffer());
    frames.push({ bytes: frame, duration });
    if (frames.length > 1 && !job.policy.animation.available)
      throw new Error('Animated pictures are unavailable under the current picture rules.');
    animationBytes += pictureAnimationFrameBytes(frame);
  }

  function validateCompletedAnimation(animated: boolean) {
    if (animated && !job.policy.animation.available)
      throw new Error('Animated pictures are unavailable under the current picture rules.');
    if (animated && plannedFrames > capacity) throw new OutputFrameLimitError(job.policy, limits);
  }

  async function finishAttempt(summary: { animated: boolean; loop: number }): Promise<GifAttempt> {
    signal.throwIfAborted();
    if (!source || !output || !frames.length) throw new Error('Unable to decode this GIF picture.');
    await yieldPictureWork(signal, offscreen);
    validateCompletedAnimation(summary.animated);
    if (animationIsOversized()) return { kind: 'oversized', durations };
    const blob = await encodeGifResult(job, output, frames, summary, quality, signal);
    signal.throwIfAborted();
    if (summary.animated && blob.size > job.policy.maxOutputBytes)
      return { kind: 'oversized', durations };
    return {
      kind: 'fitted',
      result: { ok: true, blob, width: source.width, height: source.height },
    };
  }

  try {
    let step = decoder.next();
    while (!step.done) {
      await yieldPictureWork(signal, offscreen);
      const value = step.value;
      if (value.kind === 'size') {
        initializeCanvases(value);
      } else if (value.kind === 'frame') {
        const index = durations.length;
        durations.push(value.duration);
        const duration = plan ? plan.get(index) : value.duration;
        if (duration !== undefined) await retainFrame(value, duration);
      }
      step = decoder.next();
    }
    return await finishAttempt(step.value);
  } finally {
    decoder.return({ loop: 1, frameCount: 0, animated: false });
    if (source) {
      source.width = 0;
      source.height = 0;
    }
    if (output) {
      output.width = 0;
      output.height = 0;
    }
  }
}

function requireGifLimits(limits: PictureDecodedLimits | undefined): PictureDecodedLimits {
  if (
    !limits ||
    ![limits.maxPixels, limits.maxDecodedBytes].every(
      (value) => Number.isSafeInteger(value) && value > 0
    )
  )
    throw new Error('Picture resource limits are unavailable. Refresh your Profile and try again.');
  return limits;
}

async function previewGif(
  job: Extract<PictureJob, { action: 'preview' }>,
  bytes: Uint8Array,
  limits: PictureDecodedLimits,
  signal: AbortSignal,
  offscreen: boolean
): Promise<Extract<PictureJobResult, { ok: true }>> {
  let dimensions: PictureDimensions | undefined;
  let frameCount = 0;
  // Validate every frame before letting the browser animate the local source.
  for (const step of decodePictureGif(bytes, limits)) {
    await yieldPictureWork(signal, offscreen);
    if (step.kind === 'size') dimensions = { width: step.width, height: step.height };
    else if (step.kind === 'frame') frameCount++;
  }
  signal.throwIfAborted();
  if (!dimensions) throw new Error('Unable to decode this GIF picture.');
  return {
    ok: true,
    blob: job.file.slice(0, job.file.size, 'image/gif'),
    ...dimensions,
    frameCount,
  };
}

/** Full-rate encoding of these sources always fails after encoding every frame that fits. */
function requireOutputFrameCapacity(
  { frameCount = 0, policy }: Extract<PictureJob, { action: 'process' }>,
  limits: PictureDecodedLimits
) {
  if (policy.animation.available && frameCount > Math.max(1, outputFrameCapacity(policy, limits)))
    throw new OutputFrameLimitError(policy, limits);
}

/** Both the worker and cooperative UI fallback own all fitting attempts for one source. */
export async function gifPictureJob(
  job: PictureJob,
  signal: AbortSignal,
  offscreen: boolean
): Promise<Extract<PictureJobResult, { ok: true }> | undefined> {
  const header = new Uint8Array(await job.file.slice(0, 6).arrayBuffer());
  signal.throwIfAborted();
  if (!['GIF87a', 'GIF89a'].includes(String.fromCharCode(...header))) return undefined;
  const limits = requireGifLimits(job.limits);
  if (job.file.size > pictureGifSourceByteLimit)
    throw new Error('This GIF exceeds the 50 MiB source file limit.');
  const bytes = new Uint8Array(await job.file.arrayBuffer());
  signal.throwIfAborted();
  if (job.action === 'preview') return previewGif(job, bytes, limits, signal, offscreen);
  const { animationQuality } = job.policy.encoding;
  const minimumQuality = Math.min(20, animationQuality);
  const qualities = [animationQuality];
  while (qualities[qualities.length - 1] > minimumQuality)
    qualities.push(Math.max(minimumQuality, qualities[qualities.length - 1] - 20));
  const maximumOutputFrames = outputFrameCapacity(job.policy, limits);
  let durations: number[] = [];
  let frameLimitError: OutputFrameLimitError | undefined;
  for (const quality of qualities) {
    await yieldPictureWork(signal, offscreen);
    let attempt: GifAttempt;
    try {
      requireOutputFrameCapacity(job, limits);
      attempt = await gifPictureAttempt(job, signal, offscreen, bytes, limits, quality);
    } catch (cause) {
      if (!(cause instanceof OutputFrameLimitError)) throw cause;
      frameLimitError = cause;
      // GIF intervals are at least 20 ms. The 50 ms plan groups at most three
      // source frames, plus at most two trailing frames merged into the last group.
      durations = await gifFrameDurations(
        bytes,
        limits,
        signal,
        offscreen,
        maximumOutputFrames * 3 + 2,
        cause
      );
      break;
    }
    if (attempt.kind === 'fitted') return attempt.result;
    durations = attempt.durations;
  }
  return fitReducedFrames(job);

  async function fitReducedFrames(processJob: Extract<PictureJob, { action: 'process' }>) {
    let previous = pictureAnimationFramePlan(durations, 0);
    let usablePlan = false;
    // Without a frame limit, every quality already failed at the full frame rate.
    const planQualities = frameLimitError ? qualities : [minimumQuality];
    for (const interval of [40, 50]) {
      const plan = pictureAnimationFramePlan(durations, interval);
      if (
        plan.length === previous.length &&
        plan.every(
          (frame, index) =>
            frame.index === previous[index].index && frame.duration === previous[index].duration
        )
      )
        continue;
      previous = plan;
      if (plan.length > maximumOutputFrames) continue;
      usablePlan = true;
      const frames = new Map(plan.map(({ index, duration }) => [index, duration]));
      for (const quality of planQualities) {
        await yieldPictureWork(signal, offscreen);
        const attempt = await gifPictureAttempt(
          processJob,
          signal,
          offscreen,
          bytes,
          limits,
          quality,
          frames
        );
        if (attempt.kind === 'fitted') return attempt.result;
      }
    }
    if (frameLimitError && !usablePlan) throw frameLimitError;
    throw new Error(
      `Processed animation cannot fit the ${processJob.policy.maxOutputBytes.toLocaleString()} byte limit. Choose another picture.`
    );
  }
}
