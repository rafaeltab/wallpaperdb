import { endianness } from 'node:os';

type Gamut = 'srgb' | 'p3' | 'rec2020';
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
    (Object.keys(colorants) as Gamut[]).find((name) =>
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
    hdr = false;
  for (let offset = 8; offset + 8 <= bytes.length; ) {
    const length = bytes.readUInt32BE(offset);
    const type = bytes.toString('ascii', offset + 4, offset + 8);
    if (type === 'IDAT' || type === 'IEND') break;
    const data = bytes.subarray(offset + 8, offset + 8 + length);
    if (type === 'IHDR') bits = pngHeaderBits(data) ?? bits;
    if (pngChunkSignalsHdr(type, data)) hdr = true;
    offset += 12 + length;
  }
  return { bits, hdr, gainMap: false };
}
const sofMarkers = new Set([
  0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf,
]);
function jpegSegmentHasGainMap(marker: number, data: Buffer): boolean {
  if (marker === 0xe2) return data.toString('ascii', 0, 4) === 'MPF\0';
  return marker === 0xe1 && data.includes('hdrgm');
}
function jpegSignals(bytes: Buffer): EncodingSignals {
  let bits: number | null = null,
    gainMap = false;
  for (let offset = 2; offset + 4 <= bytes.length; ) {
    if (bytes.readUInt8(offset) !== 0xff) break;
    const marker = bytes.readUInt8(offset + 1);
    if (marker === 0xda || marker === 0xd9) break;
    const length = bytes.readUInt16BE(offset + 2);
    const data = bytes.subarray(offset + 4, offset + 2 + length);
    if (sofMarkers.has(marker) && data.length >= 1) bits = data.readUInt8(0);
    if (jpegSegmentHasGainMap(marker, data)) gainMap = true;
    offset += 2 + length;
  }
  return { bits, hdr: false, gainMap };
}
/** Reads container headers only; decoding and pixel facts are separate. */
export function encodingSignals(format: 'jpg' | 'png' | 'webp', bytes: Buffer): EncodingSignals {
  if (format === 'png') return pngSignals(bytes);
  if (format === 'jpg') return jpegSignals(bytes);
  // Admitted lossy and lossless WebP code 8-bit samples.
  return { bits: 8, hdr: false, gainMap: false };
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
