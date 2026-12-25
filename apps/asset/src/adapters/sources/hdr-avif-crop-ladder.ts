import { type AvifAnimation, durationsToDelaysMs } from '../native/index.js';

const maxWebpDelayMs = 16777215n;
const maxSttsDelta = 0xffffffffn;

export interface PlannedAvifFrame {
  readonly index: number;
  readonly duration: number;
}

interface CropLadderStep {
  readonly minimumIntervalMs: number;
  readonly quality: number;
  readonly alphaQuality: number;
  readonly speed: number;
}

/** Ordered steps for fitting an animated HDR picture crop within its byte and frame limits.
 * Every step meets the picture fidelity class; frame dropping only merges runs of frames
 * shorter than 40 ms and then 50 ms, matching the SDR editor's policy. */
export const animatedCropLadder: readonly CropLadderStep[] = [
  { minimumIntervalMs: 0, quality: 100, alphaQuality: 100, speed: 8 },
  { minimumIntervalMs: 0, quality: 98, alphaQuality: 98, speed: 6 },
  { minimumIntervalMs: 40, quality: 100, alphaQuality: 100, speed: 8 },
  { minimumIntervalMs: 40, quality: 98, alphaQuality: 98, speed: 6 },
  { minimumIntervalMs: 50, quality: 100, alphaQuality: 100, speed: 8 },
  { minimumIntervalMs: 50, quality: 98, alphaQuality: 98, speed: 6 },
];

export interface ResolvedLadderAttempt {
  readonly plan: readonly PlannedAvifFrame[];
  readonly quality: number;
  readonly alphaQuality: number;
  readonly speed: number;
  /** True for steps on the lowest distinct frame plan, which always run in full. */
  readonly lowestPlan: boolean;
}

function maxTicksForTimescale(timescale: number): number | undefined {
  if (!Number.isSafeInteger(timescale) || timescale < 1) return undefined;
  const fromMs = (maxWebpDelayMs * BigInt(timescale)) / 1000n;
  const bounded = fromMs > maxSttsDelta ? maxSttsDelta : fromMs;
  return bounded >= 1n ? Number(bounded) : undefined;
}

function collectShortFrame(
  durations: readonly number[],
  isShort: (ticks: number) => boolean,
  maxTicks: number,
  startIndex: number
) {
  let index = startIndex;
  const frame = { index, duration: durations[index] ?? 0 };
  index++;
  while (index < durations.length) {
    const next = durations[index];
    if (next === undefined || !isShort(next) || !isShort(frame.duration)) break;
    if (frame.duration + next > maxTicks) break;
    frame.duration += next;
    index++;
  }
  return { frame, nextIndex: index };
}

function appendShortFrameRun(
  frames: { index: number; duration: number }[],
  durations: readonly number[],
  isShort: (ticks: number) => boolean,
  maxTicks: number,
  index: number
): number {
  const start = frames.length;
  while (index < durations.length) {
    const first = durations[index];
    if (first === undefined || !isShort(first)) break;
    const collected = collectShortFrame(durations, isShort, maxTicks, index);
    index = collected.nextIndex;
    const previous = frames.at(-1);
    const canFoldTrailing =
      isShort(collected.frame.duration) &&
      frames.length > start &&
      previous !== undefined &&
      previous.duration + collected.frame.duration <= maxTicks;
    if (canFoldTrailing) previous.duration += collected.frame.duration;
    else frames.push(collected.frame);
  }
  return index;
}

function validPlanInputs(
  durations: readonly number[],
  maxTicks: number | undefined,
  minimumIntervalMs: number
): maxTicks is number {
  if (!durations.length || maxTicks === undefined) return false;
  if (!Number.isSafeInteger(minimumIntervalMs) || minimumIntervalMs < 0) return false;
  return durations.every((ticks) => Number.isSafeInteger(ticks) && ticks >= 1 && ticks <= maxTicks);
}

function keepAtLeastTwoFrames(
  frames: { index: number; duration: number }[],
  durations: readonly number[]
) {
  if (frames.length !== 1 || durations.length <= 1) return true;
  const last = durations[durations.length - 1];
  const first = frames[0];
  if (last === undefined || first === undefined || first.duration <= last) return false;
  first.duration -= last;
  frames.push({ index: durations.length - 1, duration: last });
  return true;
}

/** Coalesces only runs of frames shorter than `minimumIntervalMs` while keeping exact total
 * tick duration and at least two frames when given an animation. Frames already at or above
 * `minimumIntervalMs` stay unchanged. */
export function planAnimatedAvifFrames(
  durations: readonly number[],
  timescale: number,
  minimumIntervalMs: number
): readonly PlannedAvifFrame[] | undefined {
  const maxTicks = maxTicksForTimescale(timescale);
  if (!validPlanInputs(durations, maxTicks, minimumIntervalMs)) return undefined;
  const threshold = BigInt(minimumIntervalMs) * BigInt(timescale);
  const isShort = (ticks: number) => BigInt(ticks) * 1000n < threshold;
  const frames: { index: number; duration: number }[] = [];
  for (let index = 0; index < durations.length; ) {
    const duration = durations[index];
    if (duration === undefined) break;
    if (!isShort(duration)) {
      frames.push({ index, duration });
      index++;
      continue;
    }
    index = appendShortFrameRun(frames, durations, isShort, maxTicks, index);
  }
  return keepAtLeastTwoFrames(frames, durations) ? frames : undefined;
}

const planKey = (plan: readonly PlannedAvifFrame[]) =>
  plan.map((frame) => `${frame.index}:${frame.duration}`).join(',');

/** Expands `animatedCropLadder` for one sequence, dropping steps that exceed `maxOutputFrames`,
 * cannot be represented in whole milliseconds, or repeat an earlier identical plan and quality. */
export function buildCropLadderAttempts(
  animation: Pick<AvifAnimation, 'durations' | 'timescale'>,
  maxOutputFrames?: number,
  ladder: readonly CropLadderStep[] = animatedCropLadder
): readonly ResolvedLadderAttempt[] {
  const maxAllowed = maxOutputFrames ?? animation.durations.length;
  if (maxAllowed < 2) return [];
  const planCache = new Map<number, readonly PlannedAvifFrame[] | undefined>();
  const planFor = (minimumIntervalMs: number) => {
    if (!planCache.has(minimumIntervalMs)) {
      const planned = planAnimatedAvifFrames(
        animation.durations,
        animation.timescale,
        minimumIntervalMs
      );
      const valid =
        planned &&
        planned.length >= 2 &&
        planned.length <= maxAllowed &&
        durationsToDelaysMs(
          planned.map((frame) => frame.duration),
          animation.timescale
        )
          ? planned
          : undefined;
      planCache.set(minimumIntervalMs, valid);
    }
    return planCache.get(minimumIntervalMs);
  };

  const seenSteps = new Set<string>();
  const resolved: {
    readonly plan: readonly PlannedAvifFrame[];
    readonly key: string;
    readonly quality: number;
    readonly alphaQuality: number;
    readonly speed: number;
  }[] = [];
  for (const step of ladder) {
    const plan = planFor(step.minimumIntervalMs);
    if (!plan) continue;
    const key = planKey(plan);
    const stepKey = `${key}|${step.quality}|${step.alphaQuality}|${step.speed}`;
    if (seenSteps.has(stepKey)) continue;
    seenSteps.add(stepKey);
    resolved.push({
      plan,
      key,
      quality: step.quality,
      alphaQuality: step.alphaQuality,
      speed: step.speed,
    });
  }
  const lastPlanKey = resolved.at(-1)?.key;
  return resolved.map(({ plan, key, quality, alphaQuality, speed }) => ({
    plan,
    quality,
    alphaQuality,
    speed,
    lowestPlan: key === lastPlanKey,
  }));
}

interface CropSampleSelection {
  readonly frames: readonly PlannedAvifFrame[];
  readonly runLength: number;
}

const sampleRunLength = 3;
const minFramesForSampling = 16;
const skipSafetyMargin = 1.25;

/** Picks disjoint short runs of consecutive frames spread evenly across the sequence, starting at
 * frame 0, so both uneven sequences and inter-frame compression are represented. */
export function sampleCropPlan(plan: readonly PlannedAvifFrame[]): CropSampleSelection | undefined {
  if (plan.length < minFramesForSampling) return undefined;
  const runCount = plan.length >= 24 ? 4 : 3;
  const frames: PlannedAvifFrame[] = [];
  for (let run = 0; run < runCount; run++) {
    const start = Math.min(
      plan.length - sampleRunLength,
      Math.floor((run * plan.length) / runCount)
    );
    for (let offset = 0; offset < sampleRunLength; offset++) {
      const frame = plan[start + offset];
      if (!frame) return undefined;
      frames.push(frame);
    }
  }
  return { frames, runLength: sampleRunLength };
}

const containerBoxes: ReadonlySet<string> = new Set(['moov', 'trak', 'mdia', 'minf', 'stbl']);

function readStszBox(
  view: DataView,
  payloadStart: number,
  boxEnd: number,
  expectedFrames: number
): readonly number[] | undefined {
  // FullBox header (4) + sample_size (4) + sample_count (4)
  if (payloadStart + 12 > boxEnd) return undefined;
  const constantSize = view.getUint32(payloadStart + 4, false);
  const count = view.getUint32(payloadStart + 8, false);
  if (count !== expectedFrames) return undefined;
  if (constantSize > 0) return Array.from({ length: count }, () => constantSize);
  const tableStart = payloadStart + 12;
  if (tableStart + count * 4 > boxEnd) return undefined;
  const sizes: number[] = [];
  for (let index = 0; index < count; index++)
    sizes.push(view.getUint32(tableStart + index * 4, false));
  return sizes;
}

function readBoxHeader(view: DataView, offset: number, end: number) {
  let size = view.getUint32(offset, false);
  const type = String.fromCharCode(
    view.getUint8(offset + 4),
    view.getUint8(offset + 5),
    view.getUint8(offset + 6),
    view.getUint8(offset + 7)
  );
  let header = 8;
  if (size === 1) {
    if (offset + 16 > end) return undefined;
    size = Number(view.getBigUint64(offset + 8, false));
    header = 16;
  } else if (size === 0) {
    size = end - offset;
  }
  if (!Number.isSafeInteger(size) || size < header || offset + size > end) return undefined;
  return { type, header, size };
}

/** Reads and sums per-frame encoded byte sizes across every track's `stsz` box under `moov`. */
export function parseIsobmffSampleSizes(
  bytes: Uint8Array,
  expectedFrames: number
): readonly number[] | undefined {
  if (!Number.isSafeInteger(expectedFrames) || expectedFrames < 1) return undefined;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const totals = Array.from({ length: expectedFrames }, () => 0);
  let tracks = 0;

  const walk = (start: number, end: number): boolean => {
    for (let offset = start; offset + 8 <= end; ) {
      const box = readBoxHeader(view, offset, end);
      if (!box) return false;
      if (containerBoxes.has(box.type)) {
        if (!walk(offset + box.header, offset + box.size)) return false;
      } else if (box.type === 'stsz') {
        const sizes = readStszBox(view, offset + box.header, offset + box.size, expectedFrames);
        if (!sizes) return false;
        tracks++;
        for (let index = 0; index < expectedFrames; index++)
          totals[index] = (totals[index] ?? 0) + (sizes[index] ?? 0);
      }
      offset += box.size;
    }
    return true;
  };

  return walk(0, bytes.byteLength) && tracks > 0 ? totals : undefined;
}

/** Projects the full sequence size from an encoded multi-run sample by separating the real
 * keyframe (frame 0) from consecutive inter-predicted frames and ignoring artificial scene cuts
 * at the start of later runs. */
export function estimateFullSequenceBytes(
  sampleBytes: Uint8Array,
  sampleLength: number,
  runLength: number,
  fullLength: number
): number | undefined {
  if (runLength < 2 || sampleLength < runLength || fullLength < sampleLength) return undefined;
  const frameSizes = parseIsobmffSampleSizes(sampleBytes, sampleLength);
  if (!frameSizes) return undefined;
  const keyframe = frameSizes[0];
  if (keyframe === undefined) return undefined;
  let totalPayload = 0;
  let interSum = 0;
  let interCount = 0;
  for (let index = 0; index < frameSizes.length; index++) {
    const size = frameSizes[index] ?? 0;
    totalPayload += size;
    if (index % runLength !== 0) {
      interSum += size;
      interCount++;
    }
  }
  if (interCount === 0) return undefined;
  const overhead = Math.max(0, sampleBytes.byteLength - totalPayload);
  return overhead + keyframe + (fullLength - 1) * (interSum / interCount);
}

/** Returns true only when the projected full size clears `maxOutputBytes` with safety margin so
 * borderline steps still run in full. */
export function sampleExceedsLimit(
  estimatedBytes: number | undefined,
  maxOutputBytes: number
): boolean {
  return estimatedBytes !== undefined && estimatedBytes > maxOutputBytes * skipSafetyMargin;
}
