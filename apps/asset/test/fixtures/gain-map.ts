/** Test-side gain-map JPEG reader, written from ISO 21496-1, the Android Ultra HDR v1 format and
 * Apple's published HDR effect, and independent of the production container code. */
import sharp from 'sharp';
import { apply, inverse, type Matrix, type Raster, toXyz, type Triple } from './hdr-color.js';

export interface Segment {
  readonly marker: number;
  readonly payload: Buffer;
}

/** Splits concatenated JPEG images by walking markers, so it needs no MPF directory. */
export function splitJpegs(bytes: Buffer): Buffer[] {
  const images: Buffer[] = [];
  let at = 0;
  while (at + 1 < bytes.length && bytes[at] === 0xff && bytes[at + 1] === 0xd8) {
    const end = endOfImage(bytes, at);
    images.push(bytes.subarray(at, end));
    at = end;
    while (at < bytes.length && !(bytes[at] === 0xff && bytes[at + 1] === 0xd8)) at++;
  }
  return images;
}

function endOfImage(bytes: Buffer, start: number): number {
  let at = start + 2;
  for (;;) {
    if (bytes[at] !== 0xff) throw new TypeError(`No marker at ${at}`);
    const marker = bytes[at + 1] ?? 0;
    if (marker === 0xd9) return at + 2;
    const length = bytes.readUInt16BE(at + 2);
    at += 2 + length;
    if (marker !== 0xda) continue;
    // Entropy-coded data: stop at the next marker that is not stuffing or a restart.
    for (;;) {
      if (at + 1 >= bytes.length) throw new TypeError('Truncated scan');
      const next = bytes[at + 1] ?? 0;
      if (bytes[at] === 0xff && next !== 0 && !(next >= 0xd0 && next <= 0xd7) && next !== 0xff)
        break;
      at++;
    }
  }
}

export function segments(jpeg: Buffer): Segment[] {
  const found: Segment[] = [];
  let at = 2;
  while (at + 3 < jpeg.length && jpeg[at] === 0xff) {
    const marker = jpeg[at + 1] ?? 0;
    if (marker === 0xda || marker === 0xd9) break;
    const length = jpeg.readUInt16BE(at + 2);
    found.push({ marker, payload: jpeg.subarray(at + 4, at + 2 + length) });
    at += 2 + length;
  }
  return found;
}

type Three = readonly [number, number, number];

/** How a map sample becomes a linear multiplier on the base. */
export type GainModel =
  | {
      readonly kind: 'log';
      readonly family: 'iso' | 'ultra-hdr-xmp';
      readonly min: Three;
      readonly max: Three;
      readonly gamma: Three;
      readonly baseOffset: Three;
      readonly alternateOffset: Three;
      /** log2 headrooms of the base and the alternate rendition. */
      readonly baseHeadroom: number;
      readonly alternateHeadroom: number;
    }
  | {
      readonly kind: 'apple';
      readonly family: 'apple-xmp-headroom' | 'apple-maker-note';
      /** Linear headroom at full effect. */
      readonly headroom: number;
    };

const isoUrn = Buffer.from('urn:iso:std:iso:ts:21496:-1\0', 'latin1');
const xmpPrefix = Buffer.from('http://ns.adobe.com/xap/1.0/\0', 'latin1');
const exifPrefix = Buffer.from('Exif\0\0', 'latin1');

const startsWith = (payload: Buffer, prefix: Buffer) =>
  payload.subarray(0, prefix.length).equals(prefix);
const xmpOf = (jpeg: Buffer) =>
  segments(jpeg)
    .filter(({ marker, payload }) => marker === 0xe1 && startsWith(payload, xmpPrefix))
    .map(({ payload }) => payload.subarray(xmpPrefix.length).toString('utf8'));

function isoModel(map: Buffer): GainModel | undefined {
  const payload = segments(map).find(
    (segment) =>
      segment.marker === 0xe2 &&
      startsWith(segment.payload, isoUrn) &&
      segment.payload.length > isoUrn.length + 4
  )?.payload;
  if (payload === undefined) return undefined;
  const data = payload.subarray(isoUrn.length);
  if (data.readUInt16BE(0) !== 0) throw new TypeError('Unknown ISO 21496-1 minimum version');
  const flags = data[4] ?? 0;
  const channels = (flags & 0x80) !== 0 ? 3 : 1;
  let at = 5;
  const unsigned = () => {
    const value = data.readUInt32BE(at) / data.readUInt32BE(at + 4);
    at += 8;
    return value;
  };
  const signed = () => {
    const value = data.readInt32BE(at) / data.readUInt32BE(at + 4);
    at += 8;
    return value;
  };
  const baseHeadroom = unsigned();
  const alternateHeadroom = unsigned();
  const perChannel = Array.from({ length: channels }, () => ({
    min: signed(),
    max: signed(),
    gamma: unsigned(),
    baseOffset: signed(),
    alternateOffset: signed(),
  }));
  const three = (key: keyof (typeof perChannel)[number]): Three => {
    const [first, second = first, third = first] = perChannel;
    return [first?.[key] ?? 0, second?.[key] ?? 0, third?.[key] ?? 0];
  };
  return {
    kind: 'log',
    family: 'iso',
    min: three('min'),
    max: three('max'),
    gamma: three('gamma'),
    baseOffset: three('baseOffset'),
    alternateOffset: three('alternateOffset'),
    baseHeadroom,
    alternateHeadroom,
  };
}

function xmpValues(xmp: string, name: string): number[] | undefined {
  const attribute = new RegExp(`hdrgm:${name}="([^"]*)"`).exec(xmp);
  if (attribute?.[1] !== undefined) return [Number(attribute[1])];
  const element = new RegExp(`<hdrgm:${name}>([\\s\\S]*?)</hdrgm:${name}>`).exec(xmp);
  if (element?.[1] === undefined) return undefined;
  const items = [...element[1].matchAll(/<rdf:li>([^<]*)<\/rdf:li>/g)].map((m) => Number(m[1]));
  return items.length > 0 ? items : [Number(element[1])];
}

function ultraHdrModel(map: Buffer): GainModel | undefined {
  const xmp = xmpOf(map).find((packet) => packet.includes('hdrgm:Version'));
  if (xmp === undefined) return undefined;
  const three = (name: string, fallback: number): Three => {
    const [first = fallback, second = first, third = first] = xmpValues(xmp, name) ?? [];
    return [first, second, third];
  };
  const max = xmpValues(xmp, 'GainMapMax');
  const capacity = xmpValues(xmp, 'HDRCapacityMax')?.[0];
  if (max === undefined || capacity === undefined)
    throw new TypeError('Ultra HDR XMP lacks GainMapMax or HDRCapacityMax');
  return {
    kind: 'log',
    family: 'ultra-hdr-xmp',
    min: three('GainMapMin', 0),
    max: three('GainMapMax', 0),
    gamma: three('Gamma', 1),
    baseOffset: three('OffsetSDR', 1 / 64),
    alternateOffset: three('OffsetHDR', 1 / 64),
    baseHeadroom: xmpValues(xmp, 'HDRCapacityMin')?.[0] ?? 0,
    alternateHeadroom: capacity,
  };
}

function ifd(data: Buffer, offset: number, little: boolean) {
  const u16 = (at: number) => (little ? data.readUInt16LE(at) : data.readUInt16BE(at));
  const u32 = (at: number) => (little ? data.readUInt32LE(at) : data.readUInt32BE(at));
  const fields = new Map<number, { type: number; count: number; value: number }>();
  for (let i = 0; i < u16(offset); i++) {
    const at = offset + 2 + 12 * i;
    fields.set(u16(at), { type: u16(at + 2), count: u32(at + 4), value: u32(at + 8) });
  }
  return fields;
}

/** Apple's published headroom rule from MakerNote tags 33 and 48. */
function makerNoteHeadroom(base: Buffer): number {
  const exif = segments(base).find(
    ({ marker, payload }) => marker === 0xe1 && startsWith(payload, exifPrefix)
  )?.payload;
  if (exif === undefined) throw new TypeError('Apple gain map without EXIF');
  const data = exif.subarray(exifPrefix.length);
  const little = data.subarray(0, 2).toString('latin1') === 'II';
  const first = ifd(data, little ? data.readUInt32LE(4) : data.readUInt32BE(4), little);
  const notes = ifd(data, first.get(0x8769)?.value ?? 0, little).get(0x927c);
  if (notes === undefined) throw new TypeError('Apple gain map without MakerNote');
  const maker = data.subarray(notes.value, notes.value + notes.count);
  const fields = ifd(maker, 14, false);
  const rational = (tag: number) => {
    const at = fields.get(tag)?.value;
    if (at === undefined) throw new TypeError(`Apple MakerNote lacks tag ${tag}`);
    return maker.readInt32BE(at) / maker.readUInt32BE(at + 4);
  };
  const maker33 = rational(33);
  const maker48 = rational(48);
  const stops =
    maker33 < 1
      ? maker48 <= 0.01
        ? -20 * maker48 + 1.8
        : -0.101 * maker48 + 1.601
      : maker48 <= 0.01
        ? -70 * maker48 + 3
        : -0.303 * maker48 + 2303 / 1000;
  return 2 ** Math.max(stops, 0);
}

function appleModel(base: Buffer, map: Buffer): GainModel | undefined {
  const xmp = xmpOf(map).find((packet) => packet.includes('HDRGainMapVersion'));
  if (xmp === undefined) return undefined;
  const headroom = /HDRGainMapHeadroom(?:>|=")([0-9.]+)/.exec(xmp)?.[1];
  return headroom === undefined
    ? { kind: 'apple', family: 'apple-maker-note', headroom: makerNoteHeadroom(base) }
    : { kind: 'apple', family: 'apple-xmp-headroom', headroom: Number(headroom) };
}

export function gainModel(base: Buffer, map: Buffer): GainModel {
  const model = isoModel(map) ?? ultraHdrModel(map) ?? appleModel(base, map);
  if (model === undefined) throw new TypeError('No gain-map metadata');
  return model;
}

export interface Codes {
  readonly width: number;
  readonly height: number;
  readonly channels: number;
  /** Stored 8-bit codes, with no colour management applied. */
  readonly data: Buffer;
}

export async function codes(jpeg: Buffer): Promise<Codes> {
  const { data, info } = await sharp(jpeg)
    .keepIccProfile()
    .raw()
    .toBuffer({ resolveWithObject: true });
  return { width: info.width, height: info.height, channels: info.channels, data };
}

const srgbToLinear = (code: number) => {
  const v = code / 255;
  return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
};
const rec709ToLinear = (code: number) => {
  const v = code / 255;
  return v < 0.081 ? v / 4.5 : ((v + 0.099) / 1.099) ** (1 / 0.45);
};

/** Enlarges a map to the base's size with bilinear interpolation of its codes. */
export function mapAt(map: Codes, width: number, height: number): Float64Array {
  const out = new Float64Array(width * height * 3);
  const pick = (x: number, y: number, ch: number) =>
    map.data[(y * map.width + x) * map.channels + (map.channels >= 3 ? ch : 0)] ?? 0;
  for (let y = 0; y < height; y++) {
    const fy = Math.min(map.height - 1, Math.max(0, ((y + 0.5) * map.height) / height - 0.5));
    const y0 = Math.floor(fy);
    const y1 = Math.min(map.height - 1, y0 + 1);
    for (let x = 0; x < width; x++) {
      const fx = Math.min(map.width - 1, Math.max(0, ((x + 0.5) * map.width) / width - 0.5));
      const x0 = Math.floor(fx);
      const x1 = Math.min(map.width - 1, x0 + 1);
      for (let ch = 0; ch < 3; ch++) {
        const top = pick(x0, y0, ch) * (1 - (fx - x0)) + pick(x1, y0, ch) * (fx - x0);
        const bottom = pick(x0, y1, ch) * (1 - (fx - x0)) + pick(x1, y1, ch) * (fx - x0);
        out[(y * width + x) * 3 + ch] = top * (1 - (fy - y0)) + bottom * (fy - y0);
      }
    }
  }
  return out;
}

/** How much of the map a display with this linear headroom applies, from 0 to 1. */
export function weight(model: GainModel, displayHeadroom: number): number {
  const display = Math.log2(displayHeadroom);
  const [low, high] =
    model.kind === 'log'
      ? [model.baseHeadroom, model.alternateHeadroom]
      : [0, Math.log2(model.headroom)];
  return Math.min(1, Math.max(0, (display - low) / (high - low)));
}

/** Display light in the base's own primaries, in cd/m2 with SDR white at `white`. A weight of 0
 * gives the authored SDR base. */
export function reconstruct(
  base: Codes,
  map: Codes,
  model: GainModel,
  mapWeight: number,
  white = 203
): Raster {
  const gain = mapAt(map, base.width, base.height);
  const data = new Float64Array(base.width * base.height * 4);
  for (let i = 0; i < base.width * base.height; i++) {
    for (let ch = 0; ch < 3; ch++) {
      const sdr = srgbToLinear(base.data[i * base.channels + ch] ?? 0);
      const sample = (gain[i * 3 + ch] ?? 0) / 255;
      let value: number;
      if (model.kind === 'log') {
        const recovery = sample ** (1 / (model.gamma[ch] ?? 1));
        const log = (model.min[ch] ?? 0) * (1 - recovery) + (model.max[ch] ?? 0) * recovery;
        value =
          (sdr + (model.baseOffset[ch] ?? 0)) * 2 ** (log * mapWeight) -
          (model.alternateOffset[ch] ?? 0) * mapWeight;
      } else {
        const full = 1 + (model.headroom - 1) * rec709ToLinear(sample * 255);
        value = sdr * full ** mapWeight;
      }
      data[i * 4 + ch] = Math.max(0, value) * white;
    }
    data[i * 4 + 3] = 1;
  }
  return { width: base.width, height: base.height, data };
}

// IEC 61966-2-1 sRGB primaries with a D65 white.
const srgbToXyz: Matrix = [
  [0.4123907992659595, 0.357584339383878, 0.1804807884018343],
  [0.2126390058715104, 0.715168678767756, 0.0721923153607337],
  [0.0193308187155918, 0.119194779794626, 0.9505321522496608],
];
const xyzToSrgb = inverse(srgbToXyz);
const srgbEncode = (linear: number) =>
  linear <= 0.0031308 ? 12.92 * linear : 1.055 * linear ** (1 / 2.4) - 0.055;

/** The authored base as an sRGB signal in [0, 1]. Display P3 samples, which use the sRGB
 * transfer, are converted colorimetrically; colors outside sRGB clip. */
export function baseSrgbSignal(base: Codes, gamut: 'srgb' | 'p3'): Raster {
  const data = new Float64Array(base.width * base.height * 4);
  for (let i = 0; i < base.width * base.height; i++) {
    const code = (ch: number) => base.data[i * base.channels + ch] ?? 0;
    const stored: Triple = [code(0), code(1), code(2)];
    const signal =
      gamut === 'srgb'
        ? stored.map((value) => value / 255)
        : apply(
            xyzToSrgb,
            apply(toXyz.p3, [
              srgbToLinear(stored[0]),
              srgbToLinear(stored[1]),
              srgbToLinear(stored[2]),
            ])
          ).map((value) => srgbEncode(Math.min(1, Math.max(0, value))));
    data.set([signal[0] ?? 0, signal[1] ?? 0, signal[2] ?? 0, 1], i * 4);
  }
  return { width: base.width, height: base.height, data };
}
