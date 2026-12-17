import { open, type FileHandle } from 'node:fs/promises';
import { endianness } from 'node:os';
import { Transform } from 'node:stream';
import { crc32, deflateSync } from 'node:zlib';

class PngStreamError extends Error {
  readonly _tag = 'PngStreamError';
}

const gamuts = ['srgb', 'p3', 'rec2020'] as const;
type Gamut = (typeof gamuts)[number];
/** D50-adapted ICC colorants (Bradford) of each named set of primaries. */
const colorants: Readonly<Record<Gamut, readonly (readonly [number, number, number])[]>> = {
  srgb: [
    [0.436, 0.2225, 0.0139],
    [0.3851, 0.7169, 0.0971],
    [0.143, 0.0606, 0.7139],
  ],
  p3: [
    [0.5151, 0.2412, -0.0011],
    [0.292, 0.6922, 0.0419],
    [0.1571, 0.0666, 0.7841],
  ],
  rec2020: [
    [0.6735, 0.279, -0.0019],
    [0.1657, 0.6753, 0.03],
    [0.125, 0.0456, 0.7969],
  ],
};
// Profiles round colorants to s15Fixed16 and differ slightly between vendors.
const colorantTolerance = 0.003;
// H.273 transfer characteristics: 16 is SMPTE ST 2084 (PQ), 18 is ARIB STD-B67 (HLG).
const hdrTransfers = new Set([16, 18]);

function iccTags(profile: Buffer) {
  const tags = new Map<string, Buffer>();
  if (profile.length < 132 || profile.toString('ascii', 36, 40) !== 'acsp') return tags;
  const count = profile.readUInt32BE(128);
  for (let index = 0; index < count && 144 + index * 12 <= profile.length; index++) {
    const entry = 132 + index * 12;
    const offset = profile.readUInt32BE(entry + 4);
    const size = profile.readUInt32BE(entry + 8);
    if (offset + size <= profile.length)
      tags.set(
        profile.toString('ascii', entry, entry + 4),
        profile.subarray(offset, offset + size)
      );
  }
  return tags;
}
function colorant(tag: Buffer | undefined) {
  if (!tag || tag.length < 20 || tag.toString('ascii', 0, 4) !== 'XYZ ') return undefined;
  return [0, 1, 2].map((component) => tag.readInt32BE(8 + component * 4) / 65536);
}

/** Identifies the profile's primaries; transfer encoding is reported separately. */
export function iccSignals(profile: Buffer): { gamut: Gamut | null; hdr: boolean } {
  const tags = iccTags(profile);
  const cicp = tags.get('cicp');
  const hdr = !!cicp && cicp.length >= 12 && hdrTransfers.has(cicp[9] ?? -1);
  if (profile.length < 20 || profile.toString('ascii', 16, 20) !== 'RGB ')
    return { gamut: null, hdr };
  const measured = ['rXYZ', 'gXYZ', 'bXYZ'].map((signature) => colorant(tags.get(signature)));
  const gamut =
    gamuts.find((name) =>
      colorants[name].every((expected, channel) =>
        expected.every(
          (value, component) =>
            Math.abs((measured[channel]?.[component] ?? Number.NaN) - value) <= colorantTolerance
        )
      )
    ) ?? null;
  return { gamut, hdr };
}

export interface EncodingSignals {
  /** Coded sample depth, or null when the container header is unreadable. */
  readonly bits: number | null;
  /** The container signals an HDR transfer or mastering metadata. */
  readonly hdr: boolean;
  /** The container carries gain-map metadata or a secondary gain-map image. */
  readonly gainMap: boolean;
  /** Primaries declared directly in the container (e.g. PNG cICP); omitted when absent. */
  readonly gamut?: Gamut | null;
}
const cicpGamuts: Readonly<Record<number, Gamut>> = { 1: 'srgb', 9: 'rec2020', 12: 'p3' };
function pngCicpGamut(data: Buffer): Gamut | null | undefined {
  if (data.length < 4) return undefined;
  return cicpGamuts[data.readUInt8(0)] ?? null;
}
function pngHeaderBits(data: Buffer): number | null {
  if (data.length < 10) return null;
  // Palette entries are 8-bit RGB regardless of the index depth.
  return data.readUInt8(9) === 3 ? 8 : data.readUInt8(8);
}
function pngChunkSignalsHdr(type: string, data: Buffer): boolean {
  if (type === 'mDCV' || type === 'cLLI') return true;
  return type === 'cICP' && data.length >= 2 && hdrTransfers.has(data.readUInt8(1));
}
function pngSignals(bytes: Buffer): EncodingSignals {
  let bits: number | null = null,
    hdr = false,
    gamut: Gamut | null | undefined;
  for (let offset = 8; offset + 12 <= bytes.length; ) {
    const length = bytes.readUInt32BE(offset);
    if (length > bytes.length - offset - 12) break;
    const type = bytes.toString('ascii', offset + 4, offset + 8);
    if (type === 'IDAT' || type === 'IEND') break;
    const data = bytes.subarray(offset + 8, offset + 8 + length);
    if (type === 'IHDR') bits = pngHeaderBits(data) ?? bits;
    if (type === 'cICP') gamut = pngCicpGamut(data);
    if (pngChunkSignalsHdr(type, data)) hdr = true;
    offset += 12 + length;
  }
  return gamut === undefined ? { bits, hdr, gainMap: false } : { bits, hdr, gainMap: false, gamut };
}
const sofMarkers = new Set([
  0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf,
]);
const isoGainMapHeader = Buffer.from('urn:iso:std:iso:ts:21496:-1\0');
const xmpStandardHeader = Buffer.from('http://ns.adobe.com/xap/1.0/\0');
const xmpExtensionHeader = Buffer.from('http://ns.adobe.com/xmp/extension/\0');
const gainMapNamespaces = [
  'http://ns.adobe.com/hdr-gain-map/1.0/',
  'http://ns.apple.com/HDRGainMap/1.0/',
  'urn:com:apple:photo:2020:aux:hdrgainmap',
];
interface XmpFragment {
  readonly length: number;
  readonly offset: number;
  readonly data: Buffer;
}
function isStandaloneJpegMarker(marker: number): boolean {
  return marker === 0x00 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7);
}
function normalizeNamespaceCharacters(value: string): string {
  return value.replace(/&#(x[\da-fA-F]+|\d+);/g, (reference, digits: string) => {
    const code = Number(digits.startsWith('x') ? `0${digits}` : digits);
    return code < 128 ? String.fromCharCode(code) : reference;
  });
}
function hasGainMapNamespace(payload: Buffer): boolean {
  const declarations = payload
    .toString('utf8')
    .matchAll(/xmlns(?::[^ \t\r\n"'<>:=/]+)?\s*=\s*(['"])([^'"]*)\1/g);
  for (const declaration of declarations) {
    if (gainMapNamespaces.includes(normalizeNamespaceCharacters(declaration[2] ?? ''))) return true;
  }
  return false;
}
function hasGainMapXmpDeclaration(data: Buffer): boolean {
  const isXmp =
    data.subarray(0, xmpStandardHeader.length).equals(xmpStandardHeader) ||
    data.subarray(0, xmpExtensionHeader.length).equals(xmpExtensionHeader);
  return isXmp && hasGainMapNamespace(data);
}
function reconstructXmp(fragments: XmpFragment[]): Buffer | undefined {
  fragments.sort((a, b) => a.offset - b.offset);
  const length = fragments[0]?.length;
  let offset = 0;
  for (const fragment of fragments) {
    if (fragment.length !== length || fragment.offset !== offset) return undefined;
    offset += fragment.data.length;
  }
  if (offset !== length) return undefined;
  return Buffer.concat(
    fragments.map((fragment) => fragment.data),
    offset
  );
}
function hasExtendedGainMapDeclaration(payloads: Buffer[]): boolean {
  const packets = new Map<string, XmpFragment[]>();
  for (const payload of payloads) {
    if (
      payload.length <= xmpExtensionHeader.length + 40 ||
      !payload.subarray(0, xmpExtensionHeader.length).equals(xmpExtensionHeader)
    )
      continue;
    const guid = payload
      .subarray(xmpExtensionHeader.length, xmpExtensionHeader.length + 32)
      .toString('hex');
    const fragments = packets.get(guid) ?? [];
    fragments.push({
      length: payload.readUInt32BE(xmpExtensionHeader.length + 32),
      offset: payload.readUInt32BE(xmpExtensionHeader.length + 36),
      data: payload.subarray(xmpExtensionHeader.length + 40),
    });
    packets.set(guid, fragments);
  }
  for (const fragments of packets.values()) {
    const packet = reconstructXmp(fragments);
    if (packet && hasGainMapNamespace(packet)) return true;
  }
  return false;
}
function jpegApp2HasGainMap(data: Buffer): boolean {
  return (
    data.subarray(0, 4).equals(Buffer.from('MPF\0')) ||
    data.subarray(0, isoGainMapHeader.length).equals(isoGainMapHeader)
  );
}
function jpegSegmentHasGainMap(marker: number, data: Buffer): boolean {
  if (marker === 0xe2) return jpegApp2HasGainMap(data);
  return marker === 0xe1 && hasGainMapXmpDeclaration(data);
}
function nextJpegMarker(bytes: Buffer, offset: number): { marker: number; next: number } | null {
  const start = bytes.indexOf(0xff, offset);
  if (start < 0) return null;
  let cursor = start + 1;
  while (cursor < bytes.length && bytes.readUInt8(cursor) === 0xff) cursor++;
  if (cursor >= bytes.length) return null;
  return { marker: bytes.readUInt8(cursor), next: cursor + 1 };
}
function nextJpegSegment(
  bytes: Buffer,
  start: number
): { marker: number; data: Buffer; next: number } | null {
  for (let offset = start; offset < bytes.length; ) {
    const found = nextJpegMarker(bytes, offset);
    if (!found || found.marker === 0xd8 || found.marker === 0xd9) return null;
    if (isStandaloneJpegMarker(found.marker)) {
      offset = found.next;
      continue;
    }
    if (found.next + 2 > bytes.length) return null;
    const length = bytes.readUInt16BE(found.next);
    if (length < 2 || found.next + length > bytes.length) return null;
    return {
      marker: found.marker,
      data: bytes.subarray(found.next + 2, found.next + length),
      next: found.next + length,
    };
  }
  return null;
}
function jpegSignals(bytes: Buffer): EncodingSignals {
  let bits: number | null = null,
    gainMap = false;
  const xmpPayloads: Buffer[] = [];
  for (let offset = 2; ; ) {
    const segment = nextJpegSegment(bytes, offset);
    if (!segment) break;
    if (sofMarkers.has(segment.marker) && segment.data.length >= 1)
      bits = segment.data.readUInt8(0);
    if (jpegSegmentHasGainMap(segment.marker, segment.data)) gainMap = true;
    if (segment.marker === 0xe1) xmpPayloads.push(segment.data);
    offset = segment.next;
  }
  return { bits, hdr: false, gainMap: gainMap || hasExtendedGainMapDeclaration(xmpPayloads) };
}
/** Reads container headers only; decoding and pixel facts are separate. */
export function encodingSignals(format: 'jpg' | 'png' | 'webp', bytes: Buffer): EncodingSignals {
  if (format === 'png') return pngSignals(bytes);
  if (format === 'jpg') return jpegSignals(bytes);
  // Admitted lossy and lossless WebP code 8-bit samples.
  return { bits: 8, hdr: false, gainMap: false };
}

async function readExact(handle: FileHandle, offset: number, length: number) {
  const buf = Buffer.alloc(length);
  const { bytesRead } = await handle.read(buf, 0, length, offset);
  return bytesRead === length ? buf : undefined;
}

interface PngFileState {
  bits: number | null;
  hdr: boolean;
  gamut?: Gamut | null;
  cicp?: Buffer;
}

async function applyPngCicpChunk(
  handle: FileHandle,
  payloadOffset: number,
  length: number,
  state: PngFileState
) {
  if (length < 4) return;
  const data = await readExact(handle, payloadOffset, 4);
  if (!data) return;
  state.gamut = pngCicpGamut(data);
  if (length === 4) state.cicp = data;
  if (pngChunkSignalsHdr('cICP', data)) state.hdr = true;
}

async function applyPngFileChunk(
  handle: FileHandle,
  type: string,
  payloadOffset: number,
  length: number,
  state: PngFileState
) {
  if (type === 'mDCV' || type === 'cLLI') {
    state.hdr = true;
    return;
  }
  if (type === 'IHDR' && length >= 10) {
    const data = await readExact(handle, payloadOffset, 10);
    if (data) state.bits = pngHeaderBits(data) ?? state.bits;
    return;
  }
  if (type === 'cICP') await applyPngCicpChunk(handle, payloadOffset, length, state);
}

async function scanPngFile(handle: FileHandle, byteLength: number) {
  const state: PngFileState = { bits: null, hdr: false };
  const sig = await readExact(handle, 0, 8);
  if (!sig?.equals(pngSignature)) {
    const signals: EncodingSignals = { bits: null, hdr: false, gainMap: false };
    return { signals };
  }
  for (let offset = 8; offset + 12 <= byteLength; ) {
    const head = await readExact(handle, offset, 8);
    if (!head) break;
    const length = head.readUInt32BE(0);
    if (length > byteLength - offset - 12) break;
    const type = head.toString('ascii', 4, 8);
    if (type === 'IDAT' || type === 'IEND') break;
    await applyPngFileChunk(handle, type, offset + 8, length, state);
    offset += 12 + length;
  }
  const signals: EncodingSignals =
    state.gamut === undefined
      ? { bits: state.bits, hdr: state.hdr, gainMap: false }
      : { bits: state.bits, hdr: state.hdr, gainMap: false, gamut: state.gamut };
  return { signals, cicp: state.cicp };
}

const jpegWindowSize = 65536;

interface JpegWindow {
  readonly handle: FileHandle;
  readonly byteLength: number;
  readonly buf: Buffer;
  start: number;
  end: number;
}

async function refillJpegWindow(win: JpegWindow, offset: number): Promise<boolean> {
  if (offset >= win.byteLength) return false;
  const toRead = Math.min(jpegWindowSize, win.byteLength - offset);
  const { bytesRead } = await win.handle.read(win.buf, 0, toRead, offset);
  win.start = offset;
  win.end = offset + bytesRead;
  return bytesRead > 0;
}

async function nextJpegFileMarker(win: JpegWindow, start: number) {
  for (let offset = start; offset < win.byteLength; ) {
    const needsRefill =
      offset < win.start || offset >= win.end || (win.end - offset < 2 && win.end < win.byteLength);
    if (needsRefill && !(await refillJpegWindow(win, offset))) return null;
    const localStart = offset - win.start;
    const localEnd = win.end - win.start;
    const found = nextJpegMarker(win.buf.subarray(0, localEnd), localStart);
    if (found) return { marker: found.marker, next: win.start + found.next };
    const keepTrailing = localEnd - localStart > 1 && win.buf[localEnd - 1] === 0xff ? 1 : 0;
    offset = win.end - keepTrailing;
  }
  return null;
}

interface JpegFileState {
  bits: number | null;
  gainMap: boolean;
  readonly xmpPayloads: Buffer[];
}

async function applyJpegFileSegment(
  handle: FileHandle,
  marker: number,
  payloadOffset: number,
  payloadLen: number,
  state: JpegFileState
) {
  if (payloadLen <= 0) return;
  if (sofMarkers.has(marker)) {
    const data = await readExact(handle, payloadOffset, 1);
    if (data) state.bits = data.readUInt8(0);
    return;
  }
  if (marker === 0xe2) {
    const prefix = await readExact(handle, payloadOffset, Math.min(payloadLen, 32));
    if (prefix && jpegApp2HasGainMap(prefix)) state.gainMap = true;
    return;
  }
  if (marker !== 0xe1) return;
  const data = await readExact(handle, payloadOffset, payloadLen);
  if (!data) return;
  if (hasGainMapXmpDeclaration(data)) state.gainMap = true;
  state.xmpPayloads.push(data);
}

async function scanJpegFile(handle: FileHandle, byteLength: number): Promise<EncodingSignals> {
  const state: JpegFileState = { bits: null, gainMap: false, xmpPayloads: [] };
  const win: JpegWindow = {
    handle,
    byteLength,
    buf: Buffer.allocUnsafe(Math.min(jpegWindowSize, Math.max(byteLength, 1))),
    start: 0,
    end: 0,
  };
  for (let offset = 2; offset < byteLength; ) {
    const found = await nextJpegFileMarker(win, offset);
    if (!found || found.marker === 0xd8 || found.marker === 0xd9) break;
    if (isStandaloneJpegMarker(found.marker)) {
      offset = found.next;
      continue;
    }
    const lenBuf = await readExact(handle, found.next, 2);
    if (!lenBuf) break;
    const length = lenBuf.readUInt16BE(0);
    if (length < 2 || found.next + length > byteLength) break;
    await applyJpegFileSegment(handle, found.marker, found.next + 2, length - 2, state);
    offset = found.next + length;
  }
  return {
    bits: state.bits,
    hdr: false,
    gainMap: state.gainMap || hasExtendedGainMapDeclaration(state.xmpPayloads),
  };
}

/** Reads PNG cICP directly via chunk seeks in O(1) memory regardless of preceding metadata size. */
export async function readPngCicpFile(
  path: string,
  byteLength: number
): Promise<Buffer | undefined> {
  const handle = await open(path, 'r');
  try {
    return (await scanPngFile(handle, byteLength)).cicp;
  } finally {
    await handle.close();
  }
}

interface IsoBox {
  readonly type: string;
  readonly body: Buffer;
}

function isoBoxes(data: Buffer, start: number): IsoBox[] {
  const boxes: IsoBox[] = [];
  for (let offset = start; offset + 8 <= data.length; ) {
    const declared = data.readUInt32BE(offset);
    const size = declared === 0 ? data.length - offset : declared;
    if (size < 8 || offset + size > data.length) break;
    boxes.push({
      type: data.toString('ascii', offset + 4, offset + 8),
      body: data.subarray(offset + 8, offset + size),
    });
    offset += size;
  }
  return boxes;
}

interface AvifState {
  readonly bits: number[];
  hdr: boolean;
  icc: boolean;
  gamut?: Gamut | null;
}

function applyAvifColour(body: Buffer, state: AvifState) {
  const kind = body.toString('ascii', 0, 4);
  if (kind === 'prof' || kind === 'rICC') state.icc = true;
  if (kind !== 'nclx' || body.length < 10) return;
  state.gamut = cicpGamuts[body.readUInt16BE(4)] ?? null;
  if (hdrTransfers.has(body.readUInt16BE(6))) state.hdr = true;
}

function applyAvifProperty({ type, body }: IsoBox, state: AvifState) {
  if (type === 'pixi' && body.length >= 5)
    state.bits.push(...body.subarray(5, 5 + body.readUInt8(4)));
  if (type === 'colr') applyAvifColour(body, state);
  if (type === 'clli' || type === 'mdcv') state.hdr = true;
}

function infeItemType(body: Buffer) {
  const version = body.readUInt8(0);
  if (version < 2) return undefined;
  const typeOffset = version === 2 ? 8 : 10;
  return body.length >= typeOffset + 4
    ? body.toString('ascii', typeOffset, typeOffset + 4)
    : undefined;
}

function avifHasGainMapItem(iinf: Buffer) {
  if (iinf.length < 6) return false;
  const entries = isoBoxes(iinf, iinf.readUInt8(0) === 0 ? 6 : 8);
  return entries.some((entry) => entry.type === 'infe' && infeItemType(entry.body) === 'tmap');
}

/** Coded depth from every pixi property, CICP primaries and transfer from nclx colour
 * properties unless an ICC profile is present, and ISO 21496 gain-map (tmap) items. */
function avifMetaSignals(meta: Buffer): EncodingSignals {
  const state: AvifState = { bits: [], hdr: false, icc: false };
  let gainMap = false;
  for (const box of isoBoxes(meta, 4)) {
    if (box.type === 'iinf') gainMap ||= avifHasGainMapItem(box.body);
    if (box.type !== 'iprp') continue;
    for (const container of isoBoxes(box.body, 0))
      if (container.type === 'ipco')
        for (const property of isoBoxes(container.body, 0)) applyAvifProperty(property, state);
  }
  const first = state.bits[0];
  const bits = first !== undefined && state.bits.every((value) => value === first) ? first : null;
  const signals = { bits, hdr: state.hdr, gainMap };
  return state.icc || state.gamut === undefined ? signals : { ...signals, gamut: state.gamut };
}

// AVIF meta boxes hold item properties and an optional ICC profile, never coded pixels.
const maxAvifMetaBytes = 1048576;

async function scanAvifFile(handle: FileHandle, byteLength: number): Promise<EncodingSignals> {
  for (let offset = 0; offset + 8 <= byteLength; ) {
    const head = await readExact(handle, offset, 8);
    if (!head) break;
    const declared = head.readUInt32BE(0);
    const size = declared === 0 ? byteLength - offset : declared;
    if (size < 8 || offset + size > byteLength) break;
    if (head.toString('ascii', 4, 8) === 'meta') {
      const meta =
        size <= maxAvifMetaBytes ? await readExact(handle, offset + 8, size - 8) : undefined;
      return meta ? avifMetaSignals(meta) : { bits: null, hdr: false, gainMap: false };
    }
    offset += size;
  }
  return { bits: null, hdr: false, gainMap: false };
}

// WebP and GIF code 8-bit samples; GIF palette entries are 8-bit sRGB without HDR signalling.
const eightBitSignals: EncodingSignals = { bits: 8, hdr: false, gainMap: false };

/** Reads container header signals directly via chunk/marker/box seeks without a fixed prefix cap. */
export async function readEncodingSignalsFile(
  format: 'jpg' | 'png' | 'webp' | 'avif' | 'gif',
  path: string,
  byteLength: number
): Promise<EncodingSignals> {
  if (format === 'webp' || format === 'gif') return eightBitSignals;
  const handle = await open(path, 'r');
  try {
    if (format === 'avif') return await scanAvifFile(handle, byteLength);
    return format === 'png'
      ? (await scanPngFile(handle, byteLength)).signals
      : await scanJpegFile(handle, byteLength);
  } finally {
    await handle.close();
  }
}

const littleEndian = endianness() === 'LE';
const joinNative16 = (first: number, second: number) =>
  littleEndian ? first | (second << 8) : (first << 8) | second;

/** Streams raw alpha samples (native byte order for 16-bit) without retaining them. */
export function alphaCoverage(max: 255 | 65535) {
  let binary = true,
    opaque = true,
    carry: number | undefined;
  const sample = (value: number) => {
    if (value !== max) opaque = false;
    if (value !== 0 && value !== max) binary = false;
  };
  const add8 = (chunk: Uint8Array) => {
    for (const value of chunk) sample(value);
  };
  const add16 = (chunk: Uint8Array) => {
    for (const byte of chunk) {
      if (carry === undefined) carry = byte;
      else {
        sample(joinNative16(carry, byte));
        carry = undefined;
      }
    }
  };
  return {
    add: max === 255 ? add8 : add16,
    result(): 'opaque' | 'binary' | 'fractional' {
      return opaque ? 'opaque' : binary ? 'binary' : 'fractional';
    },
  };
}

const pngSignature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const pngPrivacyChunks = new Set(['tEXt', 'iTXt', 'zTXt', 'eXIf', 'tIME']);

function buildPngChunk(type: string, data: Buffer): Buffer {
  const chunk = Buffer.alloc(12 + data.length);
  chunk.writeUInt32BE(data.length, 0);
  chunk.write(type, 4, 4, 'ascii');
  data.copy(chunk, 8);
  chunk.writeUInt32BE(crc32(chunk.subarray(4, 8 + data.length)) >>> 0, 8 + data.length);
  return chunk;
}

interface PngFilterState {
  stage: 'signature' | 'header' | 'body';
  pending: Buffer;
  remaining: number;
  drop: boolean;
  currentType: string;
  preserveCicp?: Buffer;
  cicpEmitted: boolean;
  /** iCCP chunk data that replaces any Source color profile chunks. */
  iccp?: Buffer;
}

const pngProfileChunks = new Set(['iCCP', 'sRGB']);

function finishPngBody(state: PngFilterState, emit: (chunk: Buffer) => void) {
  state.stage = 'header';
  if (state.currentType !== 'IHDR') return;
  if (state.preserveCicp && !state.cicpEmitted) {
    emit(buildPngChunk('cICP', state.preserveCicp));
    state.cicpEmitted = true;
  }
  if (state.iccp) emit(buildPngChunk('iCCP', state.iccp));
}

function dropsPngChunk(state: PngFilterState) {
  const type = state.currentType;
  if (state.iccp) return pngProfileChunks.has(type);
  if (pngPrivacyChunks.has(type)) return true;
  return type === 'cICP' && state.cicpEmitted;
}

function stepPngFilter(
  state: PngFilterState,
  data: Buffer,
  emit: (chunk: Buffer) => void
): Buffer | null {
  if (state.stage === 'body') {
    const take = Math.min(state.remaining, data.length);
    if (!state.drop) emit(data.subarray(0, take));
    state.remaining -= take;
    if (state.remaining === 0) finishPngBody(state, emit);
    return data.subarray(take);
  }
  if (data.length < 8) {
    state.pending = data;
    return null;
  }
  const head = data.subarray(0, 8);
  if (state.stage === 'signature') {
    if (!head.equals(pngSignature)) throw new PngStreamError('Invalid PNG stream');
    emit(head);
    state.stage = 'header';
    return data.subarray(8);
  }
  state.currentType = head.toString('ascii', 4, 8);
  state.drop = dropsPngChunk(state);
  if (state.currentType === 'cICP') state.cicpEmitted = true;
  state.remaining = head.readUInt32BE(0) + 4;
  if (!state.drop) emit(head);
  state.stage = 'body';
  return data.subarray(8);
}

/** libvips retains PNG text/comment chunks and strips PNG cICP chunks across PNG->PNG
 * saves; this streaming filter strips privacy chunks and restores source cICP in O(1) memory. */
export function stripPngMetadataTransform(preserveCicp?: Buffer): Transform {
  return pngFilterTransform({ ...(preserveCicp ? { preserveCicp } : {}) });
}

/** Replaces a PNG's color profile chunks with the given ICC profile and keeps every other
 * chunk, including orientation metadata. */
export function replacePngIccTransform(profile: Buffer): Transform {
  return pngFilterTransform({
    iccp: Buffer.concat([Buffer.from('icc\0\0', 'latin1'), deflateSync(profile)]),
  });
}

function pngFilterTransform(options: { preserveCicp?: Buffer; iccp?: Buffer }): Transform {
  const state: PngFilterState = {
    stage: 'signature',
    pending: Buffer.alloc(0),
    remaining: 0,
    drop: false,
    currentType: '',
    ...options,
    cicpEmitted: false,
  };
  return new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      let data: Buffer | null =
        state.pending.length > 0 ? Buffer.concat([state.pending, chunk]) : chunk;
      state.pending = Buffer.alloc(0);
      try {
        while (data && data.length > 0) data = stepPngFilter(state, data, (out) => this.push(out));
        callback();
      } catch (error) {
        callback(error instanceof Error ? error : new PngStreamError('Invalid PNG stream'));
      }
    },
    flush(callback) {
      callback(
        state.pending.length > 0 || state.remaining > 0
          ? new PngStreamError('Truncated PNG stream')
          : undefined
      );
    },
  });
}
