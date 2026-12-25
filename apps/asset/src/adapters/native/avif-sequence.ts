/** Sequence timing of an animated AVIF, read from `avifdec --info`. */
export interface AvifAnimationHeader {
  /** Loop count in Asset's convention: `0` is infinite, `N >= 1` plays `N` times. */
  readonly loop: number;
  readonly timescale: number;
}

export interface AvifAnimation extends AvifAnimationHeader {
  /** Exact per-frame durations in `timescale` ticks. */
  readonly durations: readonly number[];
  /** Per-frame integer delays in milliseconds matching `durations / timescale`. */
  readonly delaysMs: readonly number[];
}

const maxWebpDelayMs = 16777215;
const maxAvifRepeats = 65534;

/** AVIF repetition counts extra plays after the first: 0 plays once, N plays N+1 times. */
function parseRepeatCount(info: string): number | undefined {
  const raw = /^\s*\*?\s*Repeat Count\s*:\s*(.*)$/m.exec(info)?.[1]?.trim();
  if (raw === 'Infinite') return 0;
  if (!raw || !/^\d+$/.test(raw)) return undefined;
  const repeats = Number(raw);
  return Number.isSafeInteger(repeats) && repeats <= maxAvifRepeats ? repeats + 1 : undefined;
}

function parseTimescale(info: string): number | undefined {
  const raw = /^\s*\*?\s*(\d+)\s+timescales per second\b/m.exec(info)?.[1];
  if (!raw) return undefined;
  const timescale = Number(raw);
  return Number.isSafeInteger(timescale) && timescale > 0 ? timescale : undefined;
}

export function parseAvifAnimationHeader(
  info: string,
  frames: number
): AvifAnimationHeader | undefined {
  if (frames < 2) return undefined;
  const loop = parseRepeatCount(info);
  const timescale = parseTimescale(info);
  return loop !== undefined && timescale !== undefined ? { loop, timescale } : undefined;
}

const frameLine =
  /^\s*\*\s*Decoded frame \[(\d+)\]\s+\[pts[^\]]+\]\s+\[duration\s+[\d.]+\s+\((\d+) timescales\)\]\s+\[(\d+)x(\d+)\]\s*$/gm;

function parseFrameDurations(
  info: string,
  expectedFrames: number,
  width: number,
  height: number
): readonly number[] | undefined {
  const durations: number[] = [];
  for (const match of info.matchAll(frameLine)) {
    const index = Number(match[1]);
    const ticks = Number(match[2]);
    const frameW = Number(match[3]);
    const frameH = Number(match[4]);
    if (index !== durations.length || frameW !== width || frameH !== height) return undefined;
    if (!Number.isSafeInteger(ticks) || ticks <= 0) return undefined;
    durations.push(ticks);
  }
  return durations.length === expectedFrames ? durations : undefined;
}

export function durationsToDelaysMs(
  durations: readonly number[],
  timescale: number
): readonly number[] | undefined {
  const delays: number[] = [];
  let acc = 0;
  let prevMs = 0;
  for (const ticks of durations) {
    if (!Number.isSafeInteger(ticks) || ticks <= 0) return undefined;
    acc += ticks;
    const nextMs = Math.round((acc * 1000) / timescale);
    const delay = Math.max(1, nextMs - prevMs);
    if (delay > maxWebpDelayMs) return undefined;
    delays.push(delay);
    prevMs += delay;
  }
  return delays.length > 0 ? delays : undefined;
}

export function parseAvifSequenceTiming(
  info: string,
  frames: number,
  width: number,
  height: number
): AvifAnimation | undefined {
  const header = parseAvifAnimationHeader(info, frames);
  if (!header) return undefined;
  const durations = parseFrameDurations(info, frames, width, height);
  if (!durations) return undefined;
  const delaysMs = durationsToDelaysMs(durations, header.timescale);
  return delaysMs ? { ...header, durations, delaysMs } : undefined;
}

export const avifRepetitionArg = (loop: number) => (loop === 0 ? 'infinite' : String(loop - 1));

export function combineAlphaCoverage(
  current: 'opaque' | 'binary' | 'fractional',
  next: 'opaque' | 'binary' | 'fractional'
): 'opaque' | 'binary' | 'fractional' {
  if (current === 'fractional' || next === 'fractional') return 'fractional';
  return current === 'binary' || next === 'binary' ? 'binary' : 'opaque';
}
