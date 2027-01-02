/** The four gain-map JPEG models. Each declares its gain differently, so each is read by its
 * own rule and never converted into another. */
export type GainMapFamily = 'iso' | 'ultra-hdr' | 'apple' | 'apple-maker-note';

interface Segment {
  readonly marker: number;
  readonly data: Buffer;
}

type Triple = readonly [number, number, number];

/** How a map sample in [0, 1] becomes a gain on the base's linear light. */
export type Gain =
  | {
      /** Per channel, `(base + offsetSdr) * 2 ** gain - offsetHdr`, with the gain between min and
       * max in stops. */
      readonly kind: 'log';
      readonly min: Triple;
      readonly max: Triple;
      readonly gamma: Triple;
      readonly offsetSdr: Triple;
      readonly offsetHdr: Triple;
      /** Whether the gain applies in the base's primaries instead of the map profile's. */
      readonly inBasePrimaries: boolean;
    }
  /** Apple's `base * (1 + (headroom - 1) * light)`, from the sample's BT.709 light. */
  | { readonly kind: 'apple' };

export interface GainMapParameters {
  readonly family: GainMapFamily;
  /** How far the full effect reaches above SDR white, in stops. */
  readonly headroomStops: number;
  readonly gain: Gain;
}

const isoHeader = Buffer.from('urn:iso:std:iso:ts:21496:-1\0', 'latin1');
const xmpHeader = Buffer.from('http://ns.adobe.com/xap/1.0/\0', 'latin1');
const exifHeader = Buffer.from('Exif\0\0', 'latin1');
const startsWith = (data: Buffer, prefix: Buffer) => data.subarray(0, prefix.length).equals(prefix);
const usable = (value: number | undefined): value is number =>
  value !== undefined && Number.isFinite(value);

type ChannelGains = Omit<Extract<Gain, { kind: 'log' }>, 'kind' | 'inBasePrimaries'>;

interface LogGain extends ChannelGains {
  readonly inBasePrimaries: boolean;
  readonly baseHeadroom: number;
  readonly headroomStops: number;
}

interface IsoChannel {
  readonly low: number;
  readonly high: number;
  readonly gamma: number;
  readonly baseOffset: number;
  readonly altOffset: number;
}

function toTriple(values: readonly number[]): Triple | undefined {
  if (values.length === 1 && values[0] !== undefined) return [values[0], values[0], values[0]];
  if (
    values.length === 3 &&
    values[0] !== undefined &&
    values[1] !== undefined &&
    values[2] !== undefined
  )
    return [values[0], values[1], values[2]];
  return undefined;
}

function readIsoFraction(data: Buffer, at: number, signed: boolean): number | undefined {
  const denominator = data.readUInt32BE(at + 4);
  if (denominator === 0) return undefined;
  return (signed ? data.readInt32BE(at) : data.readUInt32BE(at)) / denominator;
}

function readIsoChannel(data: Buffer, at: number): IsoChannel | undefined {
  const low = readIsoFraction(data, at, true);
  const high = readIsoFraction(data, at + 8, true);
  const gamma = readIsoFraction(data, at + 16, false);
  const baseOffset = readIsoFraction(data, at + 24, true);
  const altOffset = readIsoFraction(data, at + 32, true);
  const valid =
    usable(low) && usable(high) && usable(gamma) && usable(baseOffset) && usable(altOffset);
  return valid && high >= low && gamma > 0
    ? { low, high, gamma, baseOffset, altOffset }
    : undefined;
}

function readIsoChannels(data: Buffer, channels: 1 | 3): ChannelGains | undefined {
  const read: IsoChannel[] = [];
  for (let channel = 0; channel < channels; channel++) {
    const parsed = readIsoChannel(data, 21 + 40 * channel);
    if (!parsed) return undefined;
    read.push(parsed);
  }
  const min = toTriple(read.map((c) => c.low));
  const max = toTriple(read.map((c) => c.high));
  const gamma = toTriple(read.map((c) => c.gamma));
  const offsetSdr = toTriple(read.map((c) => c.baseOffset));
  const offsetHdr = toTriple(read.map((c) => c.altOffset));
  if (!min || !max || !gamma || !offsetSdr || !offsetHdr) return undefined;
  return { min, max, gamma, offsetSdr, offsetHdr };
}

function validIsoHeader(
  data: Buffer
): { readonly data: Buffer; readonly channels: 1 | 3 } | undefined {
  if (data.length < 5) return undefined;
  const flags = data[4] ?? 0;
  const channels = (flags & 0x80) !== 0 ? 3 : 1;
  // A newer minimum version, reserved flags or a different length is a model not read here.
  if (data.readUInt16BE(0) !== 0 || (flags & 0x3f) !== 0 || data.length !== 21 + 40 * channels)
    return undefined;
  return { data, channels };
}

function isoPayload(
  map: readonly Segment[]
): { readonly data: Buffer; readonly channels: 1 | 3 } | 'unusable' | undefined {
  const found = map.filter(({ marker, data }) => marker === 0xe2 && startsWith(data, isoHeader));
  const [segment, second] = found;
  if (!segment) return undefined;
  if (second) return 'unusable';
  return validIsoHeader(segment.data.subarray(isoHeader.length)) ?? 'unusable';
}

/** ISO 21496-1 metadata: versions, flags, two headrooms, then five fractions per channel. */
function isoGain(map: readonly Segment[]): LogGain | 'unusable' | undefined {
  const payload = isoPayload(map);
  if (payload === undefined || payload === 'unusable') return payload;
  const { data, channels } = payload;
  const baseHeadroom = readIsoFraction(data, 5, false);
  const headroomStops = readIsoFraction(data, 13, false);
  // The base must be the SDR rendition, with the alternate above it.
  if (baseHeadroom !== 0 || !usable(headroomStops) || headroomStops <= 0) return 'unusable';
  const parsed = readIsoChannels(data, channels);
  const inBasePrimaries = ((data[4] ?? 0) & 0x40) !== 0;
  return parsed ? { ...parsed, inBasePrimaries, baseHeadroom, headroomStops } : 'unusable';
}

const xmpPackets = (segments: readonly Segment[]) =>
  segments
    .filter(({ marker, data }) => marker === 0xe1 && startsWith(data, xmpHeader))
    .map(({ data }) => data.subarray(xmpHeader.length).toString('utf8'));

/** A property written as an attribute, as element text, or as an ordered list. */
function property(xmp: string, name: string): readonly string[] | undefined {
  const attribute = new RegExp(`\\s${name}\\s*=\\s*(["'])([^"']*)\\1`).exec(xmp);
  if (attribute?.[2] !== undefined) return [attribute[2]];
  const element = new RegExp(`<${name}>([\\s\\S]*?)</${name}>`).exec(xmp);
  if (element?.[1] === undefined) return undefined;
  const items = [...element[1].matchAll(/<rdf:li>([^<]*)<\/rdf:li>/g)].map((item) => item[1] ?? '');
  return items.length > 0 ? items : [element[1]];
}
const numbers = (xmp: string, name: string, fallback: number): readonly number[] =>
  property(xmp, name)?.map((text) => (text.trim() === '' ? Number.NaN : Number(text))) ?? [
    fallback,
  ];

function validChannelRanges(min: Triple, max: Triple, gamma: Triple): boolean {
  return [0, 1, 2].every((i) => (max[i] ?? 0) >= (min[i] ?? 0) && (gamma[i] ?? 0) > 0);
}

function readUltraHdrChannels(xmp: string): ChannelGains | undefined {
  const max = toTriple(
    property(xmp, 'hdrgm:GainMapMax') ? numbers(xmp, 'hdrgm:GainMapMax', 0) : []
  );
  const min = toTriple(numbers(xmp, 'hdrgm:GainMapMin', 0));
  const gamma = toTriple(numbers(xmp, 'hdrgm:Gamma', 1));
  const offsetSdr = toTriple(numbers(xmp, 'hdrgm:OffsetSDR', 1 / 64));
  const offsetHdr = toTriple(numbers(xmp, 'hdrgm:OffsetHDR', 1 / 64));
  if (!max || !min || !gamma || !offsetSdr || !offsetHdr) return undefined;
  if (![...max, ...min, ...gamma, ...offsetSdr, ...offsetHdr].every(usable)) return undefined;
  return validChannelRanges(min, max, gamma)
    ? { min, max, gamma, offsetSdr, offsetHdr }
    : undefined;
}

function readUltraHdrHeadroom(
  xmp: string
): { readonly baseHeadroom: number; readonly headroomStops: number } | undefined {
  const [low] = numbers(xmp, 'hdrgm:HDRCapacityMin', 0);
  const [high] = property(xmp, 'hdrgm:HDRCapacityMax')
    ? numbers(xmp, 'hdrgm:HDRCapacityMax', 0)
    : [];
  return usable(low) && usable(high) && low >= 0 && high > low
    ? { baseHeadroom: low, headroomStops: high }
    : undefined;
}

function ultraHdrBaseIsSdr(xmp: string): boolean {
  const declared = property(xmp, 'hdrgm:BaseRenditionIsHDR')?.[0]?.trim().toLowerCase();
  return declared === undefined || declared === 'false';
}

/** Ultra HDR version 1 gain, from the `hdrgm` properties on the gain-map image. */
function ultraHdrGain(map: readonly Segment[]): LogGain | 'unusable' | undefined {
  const packets = xmpPackets(map).filter((xmp) => xmp.includes('hdrgm:Version'));
  const [xmp, second] = packets;
  if (xmp === undefined) return undefined;
  if (second !== undefined || property(xmp, 'hdrgm:Version')?.[0]?.trim() !== '1.0')
    return 'unusable';
  if (!ultraHdrBaseIsSdr(xmp)) return 'unusable';
  const channels = readUltraHdrChannels(xmp);
  const headroom = readUltraHdrHeadroom(xmp);
  return channels !== undefined && headroom !== undefined
    ? { ...channels, ...headroom, inBasePrimaries: true }
    : 'unusable';
}

function tiffDirectory(data: Buffer, offset: number, little: boolean) {
  const u16 = (at: number) => (little ? data.readUInt16LE(at) : data.readUInt16BE(at));
  const u32 = (at: number) => (little ? data.readUInt32LE(at) : data.readUInt32BE(at));
  const fields = new Map<number, { type: number; count: number; value: number }>();
  if (offset + 2 > data.length) return fields;
  const count = u16(offset);
  if (offset + 2 + 12 * count > data.length) return fields;
  for (let i = 0; i < count; i++) {
    const at = offset + 2 + 12 * i;
    fields.set(u16(at), { type: u16(at + 2), count: u32(at + 4), value: u32(at + 8) });
  }
  return fields;
}

const appleMakerNote = Buffer.from('Apple iOS\0\0\x01MM', 'latin1');

function exifTiff(
  base: readonly Segment[]
): { readonly data: Buffer; readonly little: boolean } | undefined {
  const blocks = base.filter(({ marker, data }) => marker === 0xe1 && startsWith(data, exifHeader));
  const [block, second] = blocks;
  if (!block || second) return undefined;
  const data = block.data.subarray(exifHeader.length);
  const order = data.toString('latin1', 0, 2);
  if (data.length < 8 || (order !== 'II' && order !== 'MM')) return undefined;
  return { data, little: order === 'II' };
}

function appleMakerBuffer(base: readonly Segment[]): Buffer | undefined {
  const tiff = exifTiff(base);
  if (!tiff) return undefined;
  const { data, little } = tiff;
  const first = tiffDirectory(data, little ? data.readUInt32LE(4) : data.readUInt32BE(4), little);
  const exif = first.get(0x8769);
  const notes = exif && tiffDirectory(data, exif.value, little).get(0x927c);
  if (notes?.type !== 7 || notes.value + notes.count > data.length) return undefined;
  const maker = data.subarray(notes.value, notes.value + notes.count);
  return startsWith(maker, appleMakerNote) ? maker : undefined;
}

function readMakerRational(
  maker: Buffer,
  fields: ReadonlyMap<
    number,
    { readonly type: number; readonly count: number; readonly value: number }
  >,
  tag: number
): number | undefined {
  const field = fields.get(tag);
  if (field?.type !== 10 || field.count !== 1 || field.value + 8 > maker.length) return undefined;
  const denominator = maker.readInt32BE(field.value + 4);
  return denominator === 0 ? undefined : maker.readInt32BE(field.value) / denominator;
}

function appleHeadroomFromTags(maker33: number, maker48: number): number {
  if (maker33 < 1) return maker48 <= 0.01 ? -20 * maker48 + 1.8 : -0.101 * maker48 + 1.601;
  return maker48 <= 0.01 ? -70 * maker48 + 3 : -0.303 * maker48 + 2303 / 1000;
}

/** Apple's published rule for the headroom of a gain map without one in its XMP, from the
 * base image's MakerNote tags 33 and 48.
 * https://developer.apple.com/documentation/appkit/applying-apple-hdr-effect-to-your-photos */
function makerNoteHeadroomStops(base: readonly Segment[]): number | undefined {
  const maker = appleMakerBuffer(base);
  if (!maker) return undefined;
  const fields = tiffDirectory(maker, 14, false);
  const maker33 = readMakerRational(maker, fields, 33);
  const maker48 = readMakerRational(maker, fields, 48);
  if (!usable(maker33) || !usable(maker48)) return undefined;
  const stops = appleHeadroomFromTags(maker33, maker48);
  return stops > 0 ? stops : undefined;
}

const appleAuxiliaryType = 'urn:com:apple:photo:2020:aux:hdrgainmap';

function appleLegacyGain(base: readonly Segment[]): GainMapParameters | 'unusable' {
  const headroomStops = makerNoteHeadroomStops(base);
  return headroomStops === undefined
    ? 'unusable'
    : { family: 'apple-maker-note', headroomStops, gain: { kind: 'apple' } };
}

function appleDeclaredGain(xmp: string): GainMapParameters | 'unusable' {
  const [headroom] = numbers(xmp, 'HDRGainMap:HDRGainMapHeadroom', 0);
  return usable(headroom) && headroom > 1
    ? { family: 'apple', headroomStops: Math.log2(headroom), gain: { kind: 'apple' } }
    : 'unusable';
}

function appleGainPacket(map: readonly Segment[]): string | 'unusable' | undefined {
  const packets = xmpPackets(map).filter((xmp) => xmp.includes('HDRGainMap:HDRGainMapVersion'));
  const [xmp, second] = packets;
  if (xmp === undefined) return undefined;
  if (second !== undefined) return 'unusable';
  return property(xmp, 'apdi:AuxiliaryImageType')?.[0]?.trim() === appleAuxiliaryType
    ? xmp
    : 'unusable';
}

function appleGain(
  base: readonly Segment[],
  map: readonly Segment[]
): GainMapParameters | 'unusable' | undefined {
  const xmp = appleGainPacket(map);
  if (xmp === undefined || xmp === 'unusable') return xmp;
  const version = property(xmp, 'HDRGainMap:HDRGainMapVersion')?.[0]?.trim();
  const declared = property(xmp, 'HDRGainMap:HDRGainMapHeadroom');
  if (version === '65536' && declared === undefined) return appleLegacyGain(base);
  return version === '131072' && declared !== undefined ? appleDeclaredGain(xmp) : 'unusable';
}

const triplesAgree = (a: Triple, b: Triple) =>
  [0, 1, 2].every((i) => Math.abs((a[i] ?? 0) - (b[i] ?? 0)) <= 0.01);

/** Two declarations of one gain must describe the same gain. */
const agree = (a: LogGain, b: LogGain) =>
  Math.abs(a.baseHeadroom - b.baseHeadroom) <= 0.01 &&
  Math.abs(a.headroomStops - b.headroomStops) <= 0.01 &&
  triplesAgree(a.min, b.min) &&
  triplesAgree(a.max, b.max) &&
  triplesAgree(a.gamma, b.gamma) &&
  triplesAgree(a.offsetSdr, b.offsetSdr) &&
  triplesAgree(a.offsetHdr, b.offsetHdr);

function resolveLogGain(
  iso: LogGain | undefined,
  ultraHdr: LogGain | undefined
): GainMapParameters | undefined {
  // An Ultra HDR file may carry both declarations; the ISO one then names the model.
  if (iso && ultraHdr && !agree(iso, ultraHdr)) return undefined;
  const declared = iso ?? ultraHdr;
  if (!declared) return undefined;
  const { baseHeadroom: _baseHeadroom, headroomStops, ...gain } = declared;
  return {
    family: iso ? 'iso' : 'ultra-hdr',
    headroomStops,
    gain: { kind: 'log', ...gain },
  };
}

/** The gain-map model of a two-image JPEG, or nothing when its gain-map data is missing,
 * damaged, contradictory or of a model this service does not read. */
export function gainMapParameters(
  base: readonly Segment[],
  map: readonly Segment[]
): GainMapParameters | undefined {
  const iso = isoGain(map);
  const ultraHdr = ultraHdrGain(map);
  const apple = appleGain(base, map);
  if (iso === 'unusable' || ultraHdr === 'unusable' || apple === 'unusable') return undefined;
  const log = resolveLogGain(iso, ultraHdr);
  if (!apple) return log;
  if (!iso) return ultraHdr ? undefined : apple;
  // Newer iPhones also state the gain as ISO 21496-1, whose curve only comes close to Apple's.
  return log && Math.abs(log.headroomStops - apple.headroomStops) <= 0.01 ? log : undefined;
}
