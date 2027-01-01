import type { GainMapJpeg } from './gain-map-jpeg.js';
import type { GainMapDeclaration } from './gain-map-writer.js';
import { linearCodes, linearToSrgb } from './srgb-transfer.js';
import { floatAt, valueAt } from './value-at.js';

/** Interleaved 8-bit samples as a decoder returns them. */
export interface Samples {
  readonly data: Uint8Array;
  readonly width: number;
  readonly height: number;
  readonly channels: number;
}

/** Interleaved RGB linear light of a square picture, with SDR white at 1. */
type Light = Float64Array;

/** Where a displayed point lies in the stored image, both as fractions, by EXIF orientation. */
const storedPoint: Readonly<Record<number, (u: number, v: number) => readonly [number, number]>> = {
  2: (u, v) => [1 - u, v],
  3: (u, v) => [1 - u, 1 - v],
  4: (u, v) => [u, 1 - v],
  5: (u, v) => [v, u],
  6: (u, v) => [v, 1 - u],
  7: (u, v) => [1 - v, 1 - u],
  8: (u, v) => [1 - v, u],
};

/** Reads the map between its samples, at a point of the picture as displayed. */
function mapReader(map: Samples, orientation: number) {
  const turn = storedPoint[orientation];
  const green = map.channels >= 3 ? 1 : 0;
  const near = (position: number, size: number) => {
    const at = Math.max(0, Math.min(size - 1, position * size - 0.5));
    const low = Math.floor(at);
    return [low, Math.min(size - 1, low + 1), at - low] as const;
  };
  return (u: number, v: number, into: Float64Array) => {
    const [x, y] = turn ? turn(u, v) : [u, v];
    const [left, right, across] = near(x, map.width);
    const [above, below, down] = near(y, map.height);
    for (let channel = 0; channel < 3; channel++) {
      const at = (row: number, column: number) =>
        valueAt(map.data, (row * map.width + column) * map.channels + channel * green);
      const upper = at(above, left) * (1 - across) + at(above, right) * across;
      const lower = at(below, left) * (1 - across) + at(below, right) * across;
      into[channel] = (upper * (1 - down) + lower * down) / 255;
    }
  };
}

const bt709ToLinear = (signal: number) =>
  signal < 0.081 ? signal / 4.5 : ((signal + 0.099) / 1.099) ** (1 / 0.45);

const maxHeadroomStops = (2 ** 32 - 1) / 2 ** 20;

function finiteLogChannel(
  min: number,
  max: number,
  gamma: number,
  offsetSdr: number,
  offsetHdr: number
) {
  if (!(gamma > 0 && max >= min)) return false;
  for (const stops of [min, max]) {
    const scale = 2 ** stops;
    if (!Number.isFinite(scale)) return false;
    if (
      !Number.isFinite(offsetSdr * scale - offsetHdr) ||
      !Number.isFinite((1 + offsetSdr) * scale - offsetHdr)
    )
      return false;
  }
  return true;
}

/** Whether a gain map's parameters stay finite in linear light and fit the ISO 21496-1 writer. */
export function supportedGainMap({
  gain,
  headroomStops,
}: Pick<GainMapJpeg, 'gain' | 'headroomStops'>): boolean {
  if (!(Number.isFinite(headroomStops) && headroomStops > 0 && headroomStops <= maxHeadroomStops))
    return false;
  if (gain.kind === 'apple') return Number.isFinite(2 ** headroomStops);
  return [0, 1, 2].every((channel) =>
    finiteLogChannel(
      valueAt(gain.min, channel),
      valueAt(gain.max, channel),
      valueAt(gain.gamma, channel),
      valueAt(gain.offsetSdr, channel),
      valueAt(gain.offsetHdr, channel)
    )
  );
}

/** The full gain of one channel: a factor from the map's sample, and how it applies to light. */
function fullGain({ gain, headroomStops }: Pick<GainMapJpeg, 'gain' | 'headroomStops'>) {
  if (gain.kind === 'apple') {
    const reach = 2 ** headroomStops - 1;
    return {
      perChannel: false,
      factor: (sample: number) => 1 + reach * bt709ToLinear(sample),
      apply: (light: number, factor: number) => light * factor,
    };
  }
  const { min, max, gamma, offsetSdr, offsetHdr } = gain;
  return {
    perChannel: [min, max, gamma].some(([red, green, blue]) => red !== green || red !== blue),
    factor: (sample: number, channel: number) => {
      const low = valueAt(min, channel);
      const position = sample ** (1 / valueAt(gamma, channel));
      return 2 ** (low + (valueAt(max, channel) - low) * position);
    },
    apply: (light: number, factor: number, channel: number) =>
      Math.max(0, (light + valueAt(offsetSdr, channel)) * factor - valueAt(offsetHdr, channel)),
  };
}

/** Which source samples each output sample averages: a triangle as wide as the reduction. */
function triangle(from: number, to: number) {
  const scale = from / to;
  const reach = Math.max(1, scale);
  return Array.from({ length: to }, (_, target) => {
    const center = (target + 0.5) * scale - 0.5;
    const taps = new Map<number, number>();
    let total = 0;
    for (let at = Math.ceil(center - reach); at <= center + reach; at++) {
      const weight = 1 - Math.abs(at - center) / reach;
      // The edge repeats beyond the picture.
      const inside = Math.max(0, Math.min(from - 1, at));
      taps.set(inside, (taps.get(inside) ?? 0) + weight);
      total += weight;
    }
    return [...taps].map(([at, weight]) => ({ at, weight: weight / total }));
  });
}

type Tap = { readonly at: number; readonly weight: number };
type RowContribution = { readonly weight: number; readonly target: number };

function resampleHorizontal(
  taps: readonly (readonly Tap[])[],
  light: Float64Array,
  narrow: Float64Array
) {
  narrow.fill(0);
  for (const [x, columns] of taps.entries())
    for (const { at, weight } of columns)
      for (let channel = 0; channel < 3; channel++)
        narrow[x * 3 + channel] =
          floatAt(narrow, x * 3 + channel) + weight * floatAt(light, at * 3 + channel);
}

function accumulateRow(
  contributions: readonly RowContribution[],
  narrow: Float64Array,
  output: Light,
  to: number
) {
  for (const { weight, target } of contributions)
    for (let i = 0; i < narrow.length; i++)
      output[target * to * 3 + i] =
        floatAt(output, target * to * 3 + i) + weight * floatAt(narrow, i);
}

/** Resamples a square that arrives row by row, so a large crop is never held in linear light. */
function squareResampler(from: number, to: number) {
  const taps = triangle(from, to);
  const rows = Array.from({ length: from }, (): RowContribution[] => []);
  for (const [target, contributors] of taps.entries())
    for (const { at, weight } of contributors) rows[at]?.push({ weight, target });
  const output: Light = new Float64Array(to * to * 3);
  const narrow = new Float64Array(to * 3);
  return {
    output,
    row: (y: number, light: Float64Array) => {
      resampleHorizontal(taps, light, narrow);
      for (const contributions of rows.slice(y, y + 1))
        accumulateRow(contributions, narrow, output, to);
    },
  };
}

export interface GainMapCrop {
  /** The base's upright samples inside the crop. */
  readonly base: Samples;
  /** The whole map as stored. */
  readonly map: Samples;
  readonly model: Pick<GainMapJpeg, 'gain' | 'headroomStops'>;
  /** The base's EXIF orientation, which holds for the map too. */
  readonly orientation: number;
  /** The whole picture's displayed size, and where the crop starts in it. */
  readonly width: number;
  readonly height: number;
  readonly left: number;
  readonly top: number;
}

/** The SDR base and the full HDR picture of a crop, each resampled in linear light. */
export function resampleCrop(crop: GainMapCrop, size: number): { sdr: Light; hdr: Light } {
  const { base, width, height, left, top } = crop;
  const read = mapReader(crop.map, crop.orientation);
  const { perChannel, factor, apply } = fullGain(crop.model);
  const sdr = squareResampler(base.width, size);
  const hdr = squareResampler(base.width, size);
  const sdrRow = new Float64Array(base.width * 3);
  const hdrRow = new Float64Array(base.width * 3);
  const gain = new Float64Array(3);
  for (let y = 0; y < base.height; y++) {
    for (let x = 0; x < base.width; x++) {
      read((left + x + 0.5) / width, (top + y + 0.5) / height, gain);
      let scale = factor(floatAt(gain, 0), 0);
      for (let channel = 0; channel < 3; channel++) {
        const at = x * 3 + channel;
        const code = valueAt(base.data, (y * base.width + x) * base.channels + channel);
        const light = floatAt(linearCodes, code);
        sdrRow[at] = light;
        // Most phones store one gain for all channels, which then needs working out only once.
        if (channel > 0 && (perChannel || floatAt(gain, channel) !== floatAt(gain, channel - 1)))
          scale = factor(floatAt(gain, channel), channel);
        hdrRow[at] = apply(light, scale, channel);
      }
    }
    sdr.row(y, sdrRow);
    hdr.row(y, hdrRow);
  }
  return { sdr: sdr.output, hdr: hdr.output };
}

export const toCodes = (light: Light) =>
  Uint8Array.from(light, (value) => Math.round(255 * Math.min(1, linearToSrgb(value))));

/** Keeps the gain finite in black without hiding steps near it. */
const offset = 1 / 1024;

/** The map that takes a base, as it decodes, to an HDR picture. */
export function gainMapBetween(
  base: Uint8Array,
  hdr: Light,
  headroomStops: number
): { samples: Uint8Array; declaration: GainMapDeclaration } {
  const stops = Float64Array.from(hdr, (light, i) =>
    Math.log2((light + offset) / (floatAt(linearCodes, valueAt(base, i)) + offset))
  );
  const range = (channel: number) => {
    let min = Number.POSITIVE_INFINITY;
    let max = Number.NEGATIVE_INFINITY;
    for (let i = channel; i < stops.length; i += 3) {
      min = Math.min(min, floatAt(stops, i));
      max = Math.max(max, floatAt(stops, i));
    }
    // A constant gain still needs a range to divide by.
    return { min, max: Math.max(max, min + 1 / 1024) };
  };
  const channels = [range(0), range(1), range(2)] as const;
  return {
    samples: Uint8Array.from(stops, (value, i) => {
      const { min, max } = channels[i % 3] ?? channels[0];
      return Math.round((255 * (value - min)) / (max - min));
    }),
    declaration: { channels, offset, headroomStops },
  };
}
