import { endianness } from 'node:os';

type Gamut = 'srgb' | 'p3' | 'rec2020';
type Matrix3 = readonly [
  readonly [number, number, number],
  readonly [number, number, number],
  readonly [number, number, number],
];

const srgbToP3: Matrix3 = [
  [0.8224619687, 0.1775380313, 0],
  [0.0331941988, 0.9668058012, 0],
  [0.0170826307, 0.0723974407, 0.9105199286],
];

const srgbToRec2020: Matrix3 = [
  [0.6274038959, 0.3292830384, 0.0433130657],
  [0.0690972894, 0.9195403951, 0.0113623156],
  [0.0163914389, 0.0880133079, 0.8955952532],
];

const srgbToLinear = (c: number) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
const linearToSrgb = (c: number) => (c <= 0.0031308 ? 12.92 * c : 1.055 * c ** (1 / 2.4) - 0.055);
const clamp01 = (c: number) => Math.max(0, Math.min(1, c));

function parseHexRgb(hex: string): readonly [number, number, number] {
  const r = Number.parseInt(hex.slice(1, 3), 16);
  const g = Number.parseInt(hex.slice(3, 5), 16);
  const b = Number.parseInt(hex.slice(5, 7), 16);
  return [r, g, b];
}

function quantize(value: number, max: 255 | 65535) {
  return Math.round(clamp01(linearToSrgb(value)) * max);
}

export function convertSrgbPadding(
  hex: string,
  gamut: Gamut,
  max: 255 | 65535
): readonly [number, number, number] {
  const [r, g, b] = parseHexRgb(hex);
  if (gamut === 'srgb') {
    const scale = max === 65535 ? 257 : 1;
    return [r * scale, g * scale, b * scale];
  }
  const linR = srgbToLinear(r / 255);
  const linG = srgbToLinear(g / 255);
  const linB = srgbToLinear(b / 255);
  const [row0, row1, row2] = gamut === 'p3' ? srgbToP3 : srgbToRec2020;
  return [
    quantize(row0[0] * linR + row0[1] * linG + row0[2] * linB, max),
    quantize(row1[0] * linR + row1[1] * linG + row1[2] * linB, max),
    quantize(row2[0] * linR + row2[1] * linG + row2[2] * linB, max),
  ];
}

export function centeredPadding(
  width: number,
  height: number,
  contentWidth: number,
  contentHeight: number
) {
  const padX = width - contentWidth;
  const padY = height - contentHeight;
  const left = Math.floor(padX / 2);
  const top = Math.floor(padY / 2);
  return { left, right: padX - left, top, bottom: padY - top };
}

type SampleCount = 1 | 2 | 3 | 4;

/** 16-bit padding samples: one grey or three RGB color samples plus an alpha sample. */
export interface Padding16 {
  readonly color: readonly [number] | readonly [number, number, number];
  readonly alpha: number;
}

function fill16BitCanvas(out: Uint16Array, channels: SampleCount, padding: Padding16) {
  const colorChannels = padding.color.length;
  for (let i = 0; i < out.length; i += channels) {
    out.set(padding.color, i);
    if (channels > colorChannels) out[i + colorChannels] = padding.alpha;
  }
}

/** Places 16-bit grey/RGB pixels (with optional alpha) centered on a 16-bit canvas without
 * 8-bit quantization of alpha or color. Source color samples must match the padding color. */
export function pad16BitCanvas(options: {
  readonly src: Uint16Array;
  readonly srcChannels: SampleCount;
  readonly contentWidth: number;
  readonly contentHeight: number;
  readonly width: number;
  readonly height: number;
  readonly padding: Padding16;
}): { readonly channels: SampleCount; readonly pixels: Uint16Array } {
  const colorChannels = options.padding.color.length;
  const srcAlpha = options.srcChannels > colorChannels;
  const withAlpha = srcAlpha || options.padding.alpha < 65535;
  const channels: SampleCount = colorChannels === 1 ? (withAlpha ? 2 : 1) : withAlpha ? 4 : 3;
  const pixels = new Uint16Array(options.width * options.height * channels);
  fill16BitCanvas(pixels, channels, options.padding);
  const { left, top } = centeredPadding(
    options.width,
    options.height,
    options.contentWidth,
    options.contentHeight
  );
  for (let y = 0; y < options.contentHeight; y++) {
    for (let x = 0; x < options.contentWidth; x++) {
      const si = (y * options.contentWidth + x) * options.srcChannels;
      const di = ((y + top) * options.width + (x + left)) * channels;
      pixels.set(options.src.subarray(si, si + colorChannels), di);
      if (channels > colorChannels)
        pixels[di + colorChannels] = srcAlpha ? Number(options.src[si + colorChannels]) : 65535;
    }
  }
  return { channels, pixels };
}

/** Composites unassociated 16-bit grey/RGB samples with a trailing alpha sample over an opaque
 * color at full precision, returning color samples only. */
export function composite16(
  src: Uint16Array,
  srcChannels: 2 | 4,
  color: readonly [number] | readonly [number, number, number]
): Uint16Array {
  const colorChannels = srcChannels - 1;
  const out = new Uint16Array((src.length / srcChannels) * colorChannels);
  for (let i = 0, o = 0; i < src.length; i += srcChannels, o += colorChannels) {
    const alpha = Number(src[i + colorChannels]) / 65535;
    for (let c = 0; c < colorChannels; c++)
      out[o + c] = Math.round(Number(src[i + c]) * alpha + Number(color[c]) * (1 - alpha));
  }
  return out;
}

const isLE = endianness() === 'LE';
const writeU16 = (buf: Buffer, val: number, offset: number) =>
  isLE ? buf.writeUInt16LE(val, offset) : buf.writeUInt16BE(val, offset);
const writeU32 = (buf: Buffer, val: number, offset: number) =>
  isLE ? buf.writeUInt32LE(val, offset) : buf.writeUInt32BE(val, offset);

type TiffEntry = readonly [number, number, number, number];

function buildTiffEntries(
  width: number,
  height: number,
  channels: SampleCount,
  byteLength: number,
  icc: Buffer | undefined
): readonly TiffEntry[] {
  const base: TiffEntry[] = [
    [256, 4, 1, width],
    [257, 4, 1, height],
    [258, 3, channels, 16],
    [259, 3, 1, 1],
    [262, 3, 1, channels <= 2 ? 1 : 2],
    [273, 4, 1, 0],
    [277, 3, 1, channels],
    [278, 4, 1, height],
    [279, 4, 1, byteLength],
  ];
  if (channels === 2 || channels === 4) base.push([338, 3, 1, 2]);
  if (icc) base.push([34675, 7, icc.length, 0]);
  return base;
}

function writeTiffEntry(
  header: Buffer,
  pos: number,
  [tag, type, count, value]: TiffEntry,
  offsets: Readonly<Record<number, number>>
) {
  writeU16(header, tag, pos);
  writeU16(header, type, pos + 2);
  writeU32(header, count, pos + 4);
  const offset = offsets[tag];
  if (offset !== undefined) writeU32(header, offset, pos + 8);
  else if (type === 3) for (let i = 0; i < count; i++) writeU16(header, value, pos + 8 + i * 2);
  else writeU32(header, value, pos + 8);
}

/** Wraps native-endian 16-bit grey/RGB pixels (with optional unassociated alpha) + optional ICC
 * profile in an uncompressed TIFF for libvips. */
export function wrapTiff16(
  width: number,
  height: number,
  channels: SampleCount,
  pixels: Uint16Array,
  icc?: Buffer
): Buffer {
  const entries = buildTiffEntries(width, height, channels, pixels.byteLength, icc);
  const ifdOffset = 8;
  const bpsOffset = ifdOffset + 2 + entries.length * 12 + 4;
  const iccOffset = bpsOffset + channels * 2;
  const pixelOffset = iccOffset + (icc ? icc.length : 0);
  const header = Buffer.alloc(pixelOffset);
  header.write(isLE ? 'II' : 'MM', 0, 'ascii');
  writeU16(header, 42, 2);
  writeU32(header, ifdOffset, 4);
  writeU16(header, entries.length, ifdOffset);
  const offsets: Record<number, number> = { 273: pixelOffset, 34675: iccOffset };
  // BitsPerSample fits inline in the entry for one or two samples.
  if (channels > 2) offsets[258] = bpsOffset;
  let pos = ifdOffset + 2;
  for (const entry of entries) {
    writeTiffEntry(header, pos, entry, offsets);
    pos += 12;
  }
  writeU32(header, 0, pos);
  for (let i = 0; i < channels; i++) writeU16(header, 16, bpsOffset + i * 2);
  if (icc) icc.copy(header, iccOffset);
  return Buffer.concat([header, Buffer.from(pixels.buffer, pixels.byteOffset, pixels.byteLength)]);
}
