import { crc32 } from 'node:zlib';
import { type GainMapJpeg, GainMapJpegError, readGainMapJpeg } from '../image/index.js';

class EncodedPolicyError extends Error {
  readonly _tag = 'EncodedPolicyError';
}

/** Container declarations matter even when a decoder exposes only an SDR primary. Returns the
 * two images of an admitted gain-map JPEG. */
export function checkEncodedPolicy(
  bytes: Buffer,
  picture: boolean,
  ignoreAppendedData = false
): GainMapJpeg | undefined {
  if (bytes[0] === 0xff && bytes[1] === 0xd8) return checkJpegPolicy(bytes, ignoreAppendedData);
  if (bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) {
    checkPngPolicy(bytes);
    return undefined;
  }
  if (
    picture &&
    bytes.toString('ascii', 0, 4) === 'RIFF' &&
    bytes.toString('ascii', 8, 12) === 'WEBP'
  ) {
    checkWebpPolicy(bytes);
  }
  return undefined;
}

function invalid(): never {
  throw new EncodedPolicyError('invalid-image');
}

function unsupported(): never {
  throw new EncodedPolicyError('unsupported-source-model');
}

/** A gain-map JPEG is admitted only as one of the models this service reads. A declaration
 * without a usable gain map is not an ordinary SDR JPEG. */
function checkJpegPolicy(bytes: Buffer, ignoreAppendedData: boolean): GainMapJpeg | undefined {
  try {
    return readGainMapJpeg(bytes, { ignoreAppendedData });
  } catch (cause) {
    if (cause instanceof GainMapJpegError) throw new EncodedPolicyError(cause.reason);
    throw cause;
  }
}

function checkPngCicp(bytes: Buffer, offset: number, size: number): void {
  if (size !== 4) invalid();
  if (
    crc32(bytes.subarray(offset + 4, offset + 8 + size)) !== bytes.readUInt32BE(offset + 8 + size)
  )
    invalid();
  // Only the established full-range sRGB declaration is supported.
  // https://www.w3.org/TR/png-3/#11cICP
  if (!bytes.subarray(offset + 8, offset + 12).equals(Buffer.from([1, 13, 0, 1]))) unsupported();
}

function checkPngPolicy(bytes: Buffer): void {
  let offset = 8;
  let seenCicp = false;
  let seenImage = false;
  while (offset + 12 <= bytes.length) {
    const size = bytes.readUInt32BE(offset);
    if (size > bytes.length - offset - 12) invalid();
    const kind = bytes.toString('ascii', offset + 4, offset + 8);
    if (kind === 'acTL') unsupported();
    if (kind === 'PLTE' || kind === 'IDAT') seenImage = true;
    if (kind === 'cICP') {
      if (seenCicp || seenImage) invalid();
      checkPngCicp(bytes, offset, size);
      seenCicp = true;
    }
    offset += size + 12;
    if (kind === 'IEND') {
      if (offset !== bytes.length) invalid();
      return;
    }
  }
  invalid();
}

function checkWebpControlChunk(bytes: Buffer, kind: string, payload: number, size: number): void {
  if (
    kind === 'VP8X' &&
    (size !== 10 ||
      (bytes.readUInt8(payload) & ~0x12) !== 0 ||
      bytes[payload + 1] !== 0 ||
      bytes[payload + 2] !== 0 ||
      bytes[payload + 3] !== 0)
  )
    throw new EncodedPolicyError('noncanonical-picture');
  if (kind === 'ANIM' && size !== 6) invalid();
}

function checkWebpPolicy(bytes: Buffer): void {
  if (bytes.readUInt32LE(4) !== bytes.length - 8) invalid();
  const chunks = (start: number, end: number, frame: boolean) => {
    let offset = start;
    while (offset + 8 <= end) {
      const kind = bytes.toString('ascii', offset, offset + 4);
      const size = bytes.readUInt32LE(offset + 4);
      const payload = offset + 8;
      const next = payload + size + (size % 2);
      if (next > end) invalid();
      const allowed = frame
        ? ['VP8 ', 'VP8L', 'ALPH']
        : ['VP8X', 'VP8 ', 'VP8L', 'ALPH', 'ANIM', 'ANMF'];
      if (!allowed.includes(kind)) throw new EncodedPolicyError('noncanonical-picture');
      checkWebpControlChunk(bytes, kind, payload, size);
      if (kind === 'ANMF') {
        if (size < 16 || (bytes.readUInt8(payload + 15) & ~3) !== 0) invalid();
        chunks(payload + 16, payload + size, true);
      }
      offset = next;
    }
    if (offset !== end) invalid();
  };
  chunks(12, bytes.length, false);
}
