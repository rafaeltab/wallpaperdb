import { readFile } from 'node:fs/promises';

export async function fixture(name: string): Promise<Buffer<ArrayBuffer>> {
  return readFile(new URL(`./${name}`, import.meta.url));
}

function uint32(value: number) {
  const bytes = Buffer.alloc(4);
  bytes.writeUInt32BE(value);
  return bytes;
}

/** One JPEG APP segment. */
export function app(marker: number, payload: string | Buffer) {
  const bytes = typeof payload === 'string' ? Buffer.from(payload) : payload;
  const header = Buffer.from([255, marker, 0, 0]);
  header.writeUInt16BE(bytes.length + 2, 2);
  return Buffer.concat([header, bytes]);
}

export function xmp(content: string) {
  return app(225, `http://ns.adobe.com/xap/1.0/\0<x:xmpmeta ${content}</x:xmpmeta>`);
}

export function withSegments(jpeg: Buffer, ...segments: Buffer[]) {
  return Buffer.concat([jpeg.subarray(0, 2), ...segments, jpeg.subarray(2)]);
}

/** Appends pictures to a JPEG and lists them in a CIPA DC-007 index, as cameras do. */
export function multiPicture(
  jpeg: Buffer,
  others: { type: number; bytes: Buffer }[],
  options: { littleEndian?: boolean; lostBytes?: number } = {}
) {
  const { littleEndian = false, lostBytes = 0 } = options;
  const count = others.length + 1;
  const index = Buffer.alloc(26 + 16 * count);
  const u16 = (value: number, at: number) =>
    littleEndian ? index.writeUInt16LE(value, at) : index.writeUInt16BE(value, at);
  const u32 = (value: number, at: number) =>
    littleEndian ? index.writeUInt32LE(value, at) : index.writeUInt32BE(value, at);
  index.write(littleEndian ? 'II*\0' : 'MM\0*', 0, 'latin1');
  u32(8, 4);
  u16(1, 8);
  u16(0xb002, 10);
  u16(7, 12);
  u32(16 * count, 14);
  u32(26, 18);
  u32(0x030000, 26);
  // Offsets count from the index, which starts 10 bytes into the file.
  let position = jpeg.length + index.length - 2;
  others.forEach(({ type, bytes }, picture) => {
    u32(type, 42 + picture * 16);
    u32(bytes.length, 46 + picture * 16);
    u32(position, 50 + picture * 16);
    position += bytes.length;
  });
  const segment = app(226, Buffer.concat([Buffer.from('MPF\0'), index]));
  const file = Buffer.concat([withSegments(jpeg, segment), ...others.map(({ bytes }) => bytes)]);
  return file.subarray(0, file.length - lostBytes);
}

export function box(type: string, ...content: Buffer[]): Buffer<ArrayBuffer> {
  const body = Buffer.concat(content);
  return Buffer.concat([uint32(body.length + 8), Buffer.from(type, 'latin1'), body]);
}

const version = (value: number) => Buffer.from([value, 0, 0, 0]);

export function nclx(transfer: number) {
  return box('colr', Buffer.from('nclx'), Buffer.from([0, 9, 0, transfer, 0, 9, 128]));
}

/** An ICC profile without color data. `transfer` adds the tag that can state HDR. */
export function profile(transfer?: number) {
  const header = Buffer.alloc(132);
  header.write('acsp', 36);
  if (transfer === undefined) return header;
  header.writeUInt32BE(1, 128);
  return Buffer.concat([
    header,
    Buffer.from('cicp'),
    uint32(144),
    uint32(12),
    Buffer.from('cicp'),
    uint32(0),
    Buffer.from([9, transfer, 0, 1]),
  ]);
}

/** A minimal AVIF still whose primary picture has the given property boxes. */
export function avif(
  properties: Buffer[],
  options: { wide?: boolean; itemType?: string; after?: Buffer[] } = {}
) {
  const { wide = false, itemType = 'av01', after = [] } = options;
  const id = (value: number) => (wide ? uint32(value) : Buffer.from([0, value]));
  const indexes = properties.flatMap((_, index) => (wide ? [128, index + 1] : [128 | (index + 1)]));
  const item = (value: number, type: string) =>
    box('infe', version(wide ? 3 : 2), id(value), Buffer.from([0, 0]), Buffer.from(`${type}\0`));
  return Buffer.concat([
    box('ftyp', Buffer.from('avif\0\0\0\0avifmif1')),
    box(
      'meta',
      version(0),
      box('pitm', version(wide ? 1 : 0), id(1)),
      box(
        'iinf',
        version(wide ? 1 : 0),
        wide ? uint32(2) : Buffer.from([0, 2]),
        item(1, 'av01'),
        item(2, itemType)
      ),
      box(
        'iprp',
        box('ipco', ...properties),
        // Another picture comes first, so the primary one has to be looked up.
        box(
          'ipma',
          Buffer.from([wide ? 1 : 0, 0, 0, wide ? 1 : 0]),
          uint32(2),
          id(2),
          Buffer.from([0]),
          id(1),
          Buffer.from([properties.length, ...indexes])
        )
      )
    ),
    ...after,
  ]);
}

export function pngChunk(type: string, data: Buffer) {
  return Buffer.concat([uint32(data.length), Buffer.from(type), data, Buffer.alloc(4)]);
}

/** Puts chunks before the pixels of a PNG. */
export function withChunks(png: Buffer, ...chunks: Buffer[]) {
  return Buffer.concat([png.subarray(0, 33), ...chunks, png.subarray(33)]);
}

/** Counts the bytes that are read from it. */
export class CountedBlob extends Blob {
  bytesRead = 0;
  override slice(start = 0, end = this.size, type = '') {
    this.bytesRead += Math.min(end, this.size) - start;
    return super.slice(start, end, type);
  }
}
