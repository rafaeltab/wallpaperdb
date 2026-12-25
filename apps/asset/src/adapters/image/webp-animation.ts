import { open } from 'node:fs/promises';

class WebpAnimationError extends Error {
  readonly _tag = 'WebpAnimationError';
}

const maxDelayMs = 0xffffff;
const frameChunks = new Set(['ALPH', 'VP8 ', 'VP8L']);

function chunk(tag: string, body: Buffer) {
  const bytes = Buffer.alloc(8 + body.length + (body.length % 2));
  bytes.write(tag, 'ascii');
  bytes.writeUInt32LE(body.length, 4);
  body.copy(bytes, 8);
  return bytes;
}

/** The image data chunks of a still WebP, which an animation frame carries unchanged. */
function frameData(still: Buffer) {
  if (still.toString('ascii', 0, 4) !== 'RIFF' || still.toString('ascii', 8, 12) !== 'WEBP')
    throw new WebpAnimationError('Not a WebP still');
  const chunks: Buffer[] = [];
  for (let offset = 12; offset + 8 <= still.length; ) {
    const size = still.readUInt32LE(offset + 4);
    const end = offset + 8 + size + (size % 2);
    if (end > still.length) throw new WebpAnimationError('Truncated WebP still');
    if (frameChunks.has(still.toString('ascii', offset, offset + 4)))
      chunks.push(still.subarray(offset, end));
    offset = end;
  }
  if (chunks.length === 0) throw new WebpAnimationError('WebP still without image data');
  return Buffer.concat(chunks);
}

/** A still WebP in the extended layout that carries the ICC profile its samples are encoded
 * in. The image data is kept byte for byte. */
export function webpStillWithProfile(
  still: Buffer,
  canvas: { readonly width: number; readonly height: number; readonly alpha: boolean },
  icc: Buffer
): Buffer {
  const extended = Buffer.alloc(10);
  extended[0] = canvas.alpha ? 0x30 : 0x20; // ICC profile, and alpha when the picture has it.
  extended.writeUIntLE(canvas.width - 1, 4, 3);
  extended.writeUIntLE(canvas.height - 1, 7, 3);
  const body = Buffer.concat([
    Buffer.from('WEBP', 'ascii'),
    chunk('VP8X', extended),
    chunk('ICCP', icc),
    frameData(still),
  ]);
  const header = Buffer.alloc(8);
  header.write('RIFF', 'ascii');
  header.writeUInt32LE(body.length, 4);
  return Buffer.concat([header, body]);
}

export interface WebpAnimationWriter {
  /** Appends a full-canvas still that replaces the previous frame for `delayMs`. */
  readonly add: (still: Buffer, delayMs: number) => Promise<void>;
  /** Completes the RIFF size and closes the file. */
  readonly close: () => Promise<void>;
}

/** Writes an animated WebP frame by frame to a new file, so each frame can be encoded
 * independently and only one is held in memory. Frames keep their exact 24-bit delays and the
 * loop count, and the animation carries the ICC profile its samples are encoded in. */
export async function createWebpAnimationWriter(
  path: string,
  canvas: {
    readonly width: number;
    readonly height: number;
    readonly loop: number;
    readonly icc?: Buffer;
  }
): Promise<WebpAnimationWriter> {
  const handle = await open(path, 'wx');
  const extended = Buffer.alloc(10);
  extended[0] = canvas.icc ? 0x32 : 0x12; // ICC profile, animation and alpha.
  extended.writeUIntLE(canvas.width - 1, 4, 3);
  extended.writeUIntLE(canvas.height - 1, 7, 3);
  const animation = Buffer.alloc(6);
  animation.writeUInt16LE(canvas.loop, 4);
  const header = Buffer.concat([
    Buffer.from('RIFF\0\0\0\0WEBP', 'ascii'),
    chunk('VP8X', extended),
    ...(canvas.icc ? [chunk('ICCP', canvas.icc)] : []),
    chunk('ANIM', animation),
  ]);
  let length = header.length;
  try {
    await handle.write(header);
  } catch (error) {
    await handle.close();
    throw error;
  }
  return {
    add: async (still, delayMs) => {
      if (!Number.isInteger(delayMs) || delayMs < 0 || delayMs > maxDelayMs)
        throw new WebpAnimationError('Unencodable frame delay');
      const frame = Buffer.alloc(16);
      frame.writeUIntLE(canvas.width - 1, 6, 3);
      frame.writeUIntLE(canvas.height - 1, 9, 3);
      frame.writeUIntLE(delayMs, 12, 3);
      frame[15] = 0x02; // Replace the canvas rather than blending; no disposal.
      const bytes = chunk('ANMF', Buffer.concat([frame, frameData(still)]));
      if (length + bytes.length - 8 > 0xffffffff)
        throw new WebpAnimationError('Animation exceeds RIFF size');
      await handle.write(bytes);
      length += bytes.length;
    },
    close: async () => {
      try {
        const size = Buffer.alloc(4);
        size.writeUInt32LE(length - 8);
        await handle.write(size, 0, 4, 4);
      } finally {
        await handle.close();
      }
    },
  };
}
