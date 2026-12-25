import sharp from 'sharp';

const chunk = (tag: string, body: Buffer) => {
  const bytes = Buffer.alloc(8 + body.length + (body.length % 2));
  bytes.write(tag);
  bytes.writeUInt32LE(body.length, 4);
  body.copy(bytes, 8);
  return bytes;
};

function riff(payload: Buffer) {
  const header = Buffer.alloc(8);
  header.write('RIFF');
  header.writeUInt32LE(payload.length, 4);
  return Buffer.concat([header, payload]);
}

// Recorded #553 input: independently encoded one-pixel frames prevent encoder coalescing.
export async function pictureAnimation(frames: number, delayMs: number, loop: number) {
  const stills = await Promise.all(
    ['#123456', 'white'].map((background) =>
      sharp({ create: { width: 1, height: 1, channels: 3, background } })
        .webp({ lossless: true })
        .toBuffer()
    )
  );
  return repeatedFrames(stills, 1, frames, delayMs, loop);
}

/** Two noisy frames in turn, which take as long to decode as a photographic animation. */
export async function noisyAnimation(side: number, frames: number, delayMs: number) {
  const stills = await Promise.all(
    [96, 160].map((mean) =>
      sharp({
        create: {
          width: side,
          height: side,
          channels: 3,
          background: 'gray',
          noise: { type: 'gaussian', mean, sigma: 40 },
        },
      })
        .webp({ quality: 1 })
        .toBuffer()
    )
  );
  return repeatedFrames(stills, side, frames, delayMs, 0);
}

function repeatedFrames(
  stills: readonly Buffer[],
  side: number,
  frames: number,
  delayMs: number,
  loop: number
) {
  const extended = Buffer.alloc(10);
  extended[0] = 2;
  extended.writeUIntLE(side - 1, 4, 3);
  extended.writeUIntLE(side - 1, 7, 3);
  const header = Buffer.alloc(16);
  header.writeUIntLE(side - 1, 6, 3);
  header.writeUIntLE(side - 1, 9, 3);
  header.writeUIntLE(delayMs, 12, 3);
  header[15] = 2;
  const animation = Buffer.alloc(6);
  animation.writeUInt16LE(loop, 4);
  return riff(
    Buffer.concat([
      Buffer.from('WEBP'),
      chunk('VP8X', extended),
      chunk('ANIM', animation),
      ...Array.from({ length: frames }, (_, i) => {
        const still = stills[i % stills.length];
        if (!still) throw new Error('Missing animation frame');
        return chunk('ANMF', Buffer.concat([header, still.subarray(12)]));
      }),
    ])
  );
}

export interface AnimationFrame {
  /** An RGBA color or raw RGBA samples covering the frame rectangle. */
  readonly fill: { r: number; g: number; b: number; alpha: number } | Buffer;
  readonly delayMs: number;
  /** Even offsets and the size of a partial frame; the whole canvas by default. */
  readonly rect?: { x: number; y: number; width: number; height: number };
  /** Replace rather than alpha-blend over the previous canvas. */
  readonly replace?: boolean;
}

/** An animated WebP of independently encoded, lossless frames, each a full or partial canvas
 * update composed by the decoder. */
export async function animatedWebp(
  width: number,
  height: number,
  loop: number,
  frames: readonly AnimationFrame[],
  icc?: Buffer
) {
  const extended = Buffer.alloc(10);
  extended[0] = icc ? 0x32 : 0x12;
  extended.writeUIntLE(width - 1, 4, 3);
  extended.writeUIntLE(height - 1, 7, 3);
  const animation = Buffer.alloc(6);
  animation.writeUInt16LE(loop, 4);
  const encoded = await Promise.all(
    frames.map(async (frame) => {
      const rect = frame.rect ?? { x: 0, y: 0, width, height };
      const image = Buffer.isBuffer(frame.fill)
        ? sharp(frame.fill, { raw: { width: rect.width, height: rect.height, channels: 4 } })
        : sharp({
            create: { width: rect.width, height: rect.height, channels: 4, background: frame.fill },
          });
      const still = await image.webp({ lossless: true }).toBuffer();
      const header = Buffer.alloc(16);
      header.writeUIntLE(rect.x / 2, 0, 3);
      header.writeUIntLE(rect.y / 2, 3, 3);
      header.writeUIntLE(rect.width - 1, 6, 3);
      header.writeUIntLE(rect.height - 1, 9, 3);
      header.writeUIntLE(frame.delayMs, 12, 3);
      header[15] = frame.replace ? 2 : 0;
      let body = still.subarray(12);
      if (body.subarray(0, 4).toString() === 'VP8X') body = body.subarray(18);
      return chunk('ANMF', Buffer.concat([header, body]));
    })
  );
  return riff(
    Buffer.concat([
      Buffer.from('WEBP'),
      chunk('VP8X', extended),
      ...(icc ? [chunk('ICCP', icc)] : []),
      chunk('ANIM', animation),
      ...encoded,
    ])
  );
}
