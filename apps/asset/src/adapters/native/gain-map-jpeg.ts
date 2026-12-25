import { encodingSignals } from './encoding.js';
import { type GainMapFamily, gainMapParameters } from './gain-map-parameters.js';

export type { GainMapFamily } from './gain-map-parameters.js';

export interface JpegSegment {
  readonly marker: number;
  readonly data: Buffer;
}

export type GainMapRejection = 'invalid-image' | 'unsupported-source-model';

export class GainMapJpegError extends Error {
  readonly _tag = 'GainMapJpegError';
  constructor(readonly reason: GainMapRejection) {
    super(reason);
  }
}

/** A JPEG whose second image is a gain map over the first, the authored SDR base. */
export interface GainMapJpeg {
  readonly family: GainMapFamily;
  /** The complete base JPEG, with its own metadata. */
  readonly base: Buffer;
  /** The complete gain-map JPEG. */
  readonly map: Buffer;
  readonly mapChannels: 1 | 3;
  /** How far the full effect reaches above SDR white, in stops. */
  readonly headroomStops: number;
}

const invalid = (): never => {
  throw new GainMapJpegError('invalid-image');
};
const unsupported = (): never => {
  throw new GainMapJpegError('unsupported-source-model');
};

interface Image {
  readonly end: number;
  readonly segments: readonly JpegSegment[];
  readonly frame: { readonly marker: number; readonly bits: number; readonly components: number };
}

const isRestart = (marker: number) => marker >= 0xd0 && marker <= 0xd7;
const isFrame = (marker: number) =>
  marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;

/** The end of entropy-coded data: the next marker that is neither stuffing nor a restart. */
function scanEnd(bytes: Buffer, start: number): number {
  for (let at = bytes.indexOf(0xff, start); at >= 0; at = bytes.indexOf(0xff, at + 1)) {
    const next = bytes[at + 1];
    if (next === undefined) break;
    if (next !== 0 && next !== 0xff && !isRestart(next)) return at;
  }
  return invalid();
}

/** Walks one JPEG image from its start marker to the byte after its end marker. */
function readImage(bytes: Buffer, start: number): Image {
  if (bytes[start] !== 0xff || bytes[start + 1] !== 0xd8) invalid();
  const segments: JpegSegment[] = [];
  let frame: Image['frame'] | undefined;
  let at = start + 2;
  for (;;) {
    if (bytes[at] !== 0xff) invalid();
    while (bytes[at + 1] === 0xff) at++;
    const marker = bytes[at + 1] ?? invalid();
    if (marker === 0xd9) break;
    if (marker === 0xd8 || marker === 0 || marker === 1 || isRestart(marker)) invalid();
    if (at + 4 > bytes.length) invalid();
    const length = bytes.readUInt16BE(at + 2);
    if (length < 2 || at + 2 + length > bytes.length) invalid();
    const data = bytes.subarray(at + 4, at + 2 + length);
    segments.push({ marker, data });
    if (isFrame(marker)) {
      if (frame || data.length < 6) invalid();
      frame = { marker, bits: data.readUInt8(0), components: data.readUInt8(5) };
    }
    at += 2 + length;
    if (marker === 0xda) at = scanEnd(bytes, at);
  }
  if (!frame) return invalid();
  return { end: at + 2, segments, frame };
}

const mpfHeader = Buffer.from('MPF\0', 'latin1');
const startsWith = (data: Buffer, prefix: Buffer) => data.subarray(0, prefix.length).equals(prefix);

interface MpfEntry {
  readonly size: number;
  readonly offset: number;
}

/** The image list of a Multi-Picture Format index. Offsets count from its TIFF header. */
function mpfEntries(data: Buffer): readonly MpfEntry[] {
  const tiff = data.subarray(mpfHeader.length);
  const order = tiff.toString('latin1', 0, 2);
  if (tiff.length < 8 || (order !== 'II' && order !== 'MM')) invalid();
  const little = order === 'II';
  const u16 = (at: number) =>
    at + 2 > tiff.length ? invalid() : little ? tiff.readUInt16LE(at) : tiff.readUInt16BE(at);
  const u32 = (at: number) =>
    at + 4 > tiff.length ? invalid() : little ? tiff.readUInt32LE(at) : tiff.readUInt32BE(at);
  if (u16(2) !== 42) invalid();
  const directory = u32(4);
  const fields = new Map<number, { count: number; value: number }>();
  for (let i = 0, count = u16(directory); i < count; i++) {
    const at = directory + 2 + 12 * i;
    fields.set(u16(at), { count: u32(at + 4), value: u32(at + 8) });
  }
  const images = fields.get(0xb001)?.value ?? invalid();
  const list = fields.get(0xb002) ?? invalid();
  if (images < 1 || images > 64 || list.count !== images * 16) invalid();
  return Array.from({ length: images }, (_, i) => ({
    size: u32(list.value + 16 * i + 4),
    offset: u32(list.value + 16 * i + 8),
  }));
}

/** Where the Multi-Picture index says the second image is; the file must agree exactly. */
function declaredMap(bytes: Buffer, primary: Image): void {
  const indexes = primary.segments.filter(
    ({ marker, data }) => marker === 0xe2 && startsWith(data, mpfHeader)
  );
  // Bytes after the image that no index accounts for are not part of any admitted model.
  const [index, second] = indexes;
  if (!index || second) {
    invalid();
    return;
  }
  const entries = mpfEntries(index.data);
  const [first, map, more] = entries;
  if (!first || !map || more) {
    unsupported();
    return;
  }
  const tiffStart = index.data.byteOffset - bytes.byteOffset + mpfHeader.length;
  // Editors that rewrite the first image's metadata leave its recorded size stale, so only
  // the second image's place and size have to match the file.
  if (
    first.offset !== 0 ||
    tiffStart + map.offset !== primary.end ||
    map.size !== bytes.length - primary.end
  )
    invalid();
}

const baselineOrProgressive = new Set([0xc0, 0xc1, 0xc2]);

/** Reads a JPEG's container. Returns nothing for an ordinary JPEG, and the two images and
 * gain-map model for an admitted gain-map JPEG. Damaged structure is `invalid-image`; a gain
 * map this service cannot interpret, or a declaration without a map, is
 * `unsupported-source-model`. */
export function readGainMapJpeg(bytes: Buffer): GainMapJpeg | undefined {
  const primary = readImage(bytes, 0);
  if (primary.end === bytes.length) {
    if (encodingSignals('jpg', bytes).gainMap) unsupported();
    return undefined;
  }
  declaredMap(bytes, primary);
  const second = readImage(bytes, primary.end);
  if (second.end !== bytes.length) invalid();
  const coded = (image: Image) =>
    image.frame.bits === 8 && baselineOrProgressive.has(image.frame.marker);
  const mapChannels = second.frame.components;
  if (!coded(primary) || !coded(second) || primary.frame.components !== 3) unsupported();
  if (mapChannels !== 1 && mapChannels !== 3) return unsupported();
  const parameters = gainMapParameters(primary.segments, second.segments);
  if (!parameters) return unsupported();
  return {
    ...parameters,
    base: bytes.subarray(0, primary.end),
    map: bytes.subarray(primary.end),
    mapChannels,
  };
}
