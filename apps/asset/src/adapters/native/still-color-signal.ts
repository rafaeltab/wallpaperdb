import { crc32 } from 'node:zlib';

class StillColorSignalError extends Error {
  readonly _tag = 'StillColorSignalError';
}

const iccMarker = Buffer.from('ICC_PROFILE\0', 'latin1');
/** One APP2 segment holds this much profile after its marker, sequence number and count. */
const maxIccSegmentBytes = 65535 - 2 - iccMarker.length - 2;

/** Where the segments that must lead a JPEG end: SOI and any JFIF or EXIF application segment
 * the encoder wrote first. */
function leadingSegmentsEnd(jpeg: Buffer) {
  if (jpeg.readUInt16BE(0) !== 0xffd8) throw new StillColorSignalError('Not a JPEG');
  let offset = 2;
  while (jpeg[offset] === 0xff && (jpeg[offset + 1] === 0xe0 || jpeg[offset + 1] === 0xe1))
    offset += 2 + jpeg.readUInt16BE(offset + 2);
  return offset;
}

/** A JPEG that carries the ICC profile its samples are encoded in. The image data is kept byte
 * for byte. */
export function jpegWithProfile(jpeg: Buffer, icc: Buffer): Buffer {
  if (icc.length > maxIccSegmentBytes) throw new StillColorSignalError('Profile needs chunking');
  const insertAt = leadingSegmentsEnd(jpeg);
  const header = Buffer.alloc(4);
  header.writeUInt16BE(0xffe2, 0);
  header.writeUInt16BE(2 + iccMarker.length + 2 + icc.length, 2);
  return Buffer.concat([
    jpeg.subarray(0, insertAt),
    header,
    iccMarker,
    Buffer.from([1, 1]), // Segment one of one.
    icc,
    jpeg.subarray(insertAt),
  ]);
}

const pngSignature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const colorChunks = new Set(['cICP', 'sRGB', 'iCCP', 'gAMA', 'cHRM']);

export function buildPngChunk(type: string, data: Buffer): Buffer {
  const chunk = Buffer.alloc(12 + data.length);
  chunk.writeUInt32BE(data.length, 0);
  chunk.write(type, 4, 4, 'ascii');
  data.copy(chunk, 8);
  chunk.writeUInt32BE(crc32(chunk.subarray(4, 8 + data.length)) >>> 0, 8 + data.length);
  return chunk;
}

/** The chunk types of a PNG up to its first image data, in order. */
function chunksBeforeImageData(png: Buffer) {
  const types: string[] = [];
  let offset = pngSignature.length;
  while (offset + 8 <= png.length) {
    const type = png.toString('latin1', offset + 4, offset + 8);
    if (type === 'IDAT') return types;
    types.push(type);
    offset += 12 + png.readUInt32BE(offset);
  }
  throw new StillColorSignalError('PNG without image data');
}

/** A PNG declared as full-range sRGB: code points for a reader that knows `cICP` and the `sRGB`
 * chunk for one that does not. The image data is kept byte for byte. */
export function pngWithSrgbSignal(png: Buffer): Buffer {
  if (!png.subarray(0, pngSignature.length).equals(pngSignature))
    throw new StillColorSignalError('Not a PNG');
  const types = chunksBeforeImageData(png);
  if (types[0] !== 'IHDR' || types.some((type) => colorChunks.has(type)))
    throw new StillColorSignalError('PNG already declares its color');
  const afterHeader = pngSignature.length + 12 + png.readUInt32BE(pngSignature.length);
  return Buffer.concat([
    png.subarray(0, afterHeader),
    // BT.709 primaries, sRGB transfer, RGB (identity) matrix, full range.
    buildPngChunk('cICP', Buffer.from([1, 13, 0, 1])),
    // Perceptual rendering intent.
    buildPngChunk('sRGB', Buffer.from([0])),
    png.subarray(afterHeader),
  ]);
}
