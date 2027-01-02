import { encodingSignals } from './encoding.js';
import { type GainMapParameters, gainMapParameters } from './gain-map-parameters.js';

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
export interface GainMapJpeg extends GainMapParameters {
  /** The complete base JPEG, with its own metadata. */
  readonly base: Buffer;
  /** The complete gain-map JPEG. */
  readonly map: Buffer;
  readonly mapChannels: 1 | 3;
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

const unexpectedMarker = (marker: number) =>
  marker === 0xd8 || marker === 0 || marker === 1 || isRestart(marker);

function readMarkerAt(
  bytes: Buffer,
  start: number
): { readonly marker: number; readonly at: number } {
  if (bytes[start] !== 0xff) invalid();
  let at = start;
  while (bytes[at + 1] === 0xff) at++;
  return { marker: bytes[at + 1] ?? invalid(), at };
}

function readSegment(
  bytes: Buffer,
  at: number,
  marker: number
): { readonly data: Buffer; readonly next: number } {
  if (unexpectedMarker(marker) || at + 4 > bytes.length) invalid();
  const length = bytes.readUInt16BE(at + 2);
  if (length < 2 || at + 2 + length > bytes.length) invalid();
  const data = bytes.subarray(at + 4, at + 2 + length);
  const next = marker === 0xda ? scanEnd(bytes, at + 2 + length) : at + 2 + length;
  return { data, next };
}

function parseFrame(
  existing: Image['frame'] | undefined,
  marker: number,
  data: Buffer
): Image['frame'] {
  if (existing || data.length < 6) invalid();
  return { marker, bits: data.readUInt8(0), components: data.readUInt8(5) };
}

/** Walks one JPEG image from its start marker to the byte after its end marker. */
function readImage(bytes: Buffer, start: number): Image {
  if (bytes[start] !== 0xff || bytes[start + 1] !== 0xd8) invalid();
  const segments: JpegSegment[] = [];
  let frame: Image['frame'] | undefined;
  let at = start + 2;
  for (;;) {
    const found = readMarkerAt(bytes, at);
    if (found.marker === 0xd9) return frame ? { end: found.at + 2, segments, frame } : invalid();
    const segment = readSegment(bytes, found.at, found.marker);
    segments.push({ marker: found.marker, data: segment.data });
    if (isFrame(found.marker)) frame = parseFrame(frame, found.marker, segment.data);
    at = segment.next;
  }
}

const mpfHeader = Buffer.from('MPF\0', 'latin1');
const startsWith = (data: Buffer, prefix: Buffer) => data.subarray(0, prefix.length).equals(prefix);

interface MpfEntry {
  readonly size: number;
  readonly offset: number;
}

function mpfReaders(tiff: Buffer) {
  const order = tiff.toString('latin1', 0, 2);
  if (tiff.length < 8 || (order !== 'II' && order !== 'MM')) invalid();
  const little = order === 'II';
  const u16 = (at: number) =>
    at + 2 > tiff.length ? invalid() : little ? tiff.readUInt16LE(at) : tiff.readUInt16BE(at);
  const u32 = (at: number) =>
    at + 4 > tiff.length ? invalid() : little ? tiff.readUInt32LE(at) : tiff.readUInt32BE(at);
  if (u16(2) !== 42) invalid();
  return { u16, u32 };
}

function readMpfFields(
  u16: (at: number) => number,
  u32: (at: number) => number,
  directory: number
) {
  const fields = new Map<number, { count: number; value: number }>();
  for (let i = 0, count = u16(directory); i < count; i++) {
    const at = directory + 2 + 12 * i;
    fields.set(u16(at), { count: u32(at + 4), value: u32(at + 8) });
  }
  return fields;
}

/** The image list of a Multi-Picture Format index. Offsets count from its TIFF header. */
function mpfEntries(data: Buffer): readonly MpfEntry[] {
  const { u16, u32 } = mpfReaders(data.subarray(mpfHeader.length));
  const fields = readMpfFields(u16, u32, u32(4));
  const images = fields.get(0xb001)?.value ?? invalid();
  const list = fields.get(0xb002) ?? invalid();
  if (images < 1 || images > 64 || list.count !== images * 16) invalid();
  return Array.from({ length: images }, (_, i) => ({
    size: u32(list.value + 16 * i + 4),
    offset: u32(list.value + 16 * i + 8),
  }));
}

/** The size of the second image, which the Multi-Picture index must place right after the first. */
function declaredMapSize(bytes: Buffer, primary: Image): number {
  const indexes = primary.segments.filter(
    ({ marker, data }) => marker === 0xe2 && startsWith(data, mpfHeader)
  );
  // Bytes after the image that no index accounts for are not part of any admitted model.
  const [index, second] = indexes;
  if (!index || second) return invalid();
  const entries = mpfEntries(index.data);
  const [first, map, more] = entries;
  if (!first || !map || more) return unsupported();
  const tiffStart = index.data.byteOffset - bytes.byteOffset + mpfHeader.length;
  // Editors that rewrite the first image's metadata leave its recorded size stale, so only
  // the second image's place and size have to match the file.
  if (first.offset !== 0 || tiffStart + map.offset !== primary.end) invalid();
  return map.size;
}

function readIndexedMap(bytes: Buffer, primary: Image): Image {
  const size = declaredMapSize(bytes, primary);
  const map = readImage(bytes, primary.end);
  if (map.end !== primary.end + size) invalid();
  return map;
}

const baselineOrProgressive = new Set([0xc0, 0xc1, 0xc2]);

/** Reads a JPEG's container. Returns nothing for an ordinary JPEG, and the two images and
 * gain-map model for an admitted gain-map JPEG. Damaged structure is `invalid-image`; a gain
 * map this service cannot interpret, or a declaration without a map, is
 * `unsupported-source-model`.
 *
 * Phones append data to a photo, such as the video of a motion photo. That is refused too, unless
 * the caller ignores it. */
export function readGainMapJpeg(
  bytes: Buffer,
  { ignoreAppendedData = false } = {}
): GainMapJpeg | undefined {
  const primary = readImage(bytes, 0);
  if (primary.end === bytes.length) {
    if (encodingSignals('jpg', bytes).gainMap) unsupported();
    return undefined;
  }
  const second = readIndexedMap(bytes, primary);
  if (second.end !== bytes.length && !ignoreAppendedData) invalid();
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
    map: bytes.subarray(primary.end, second.end),
    mapChannels,
  };
}
