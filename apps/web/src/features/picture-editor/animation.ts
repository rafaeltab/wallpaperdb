import type { PictureDecodedLimits } from './contract';

/** GIF delays follow browser playback: unspecified or <=10ms displays for 100ms. */
export function pictureAnimationTiming(delays: readonly number[], repetitions?: number) {
  if (
    repetitions !== undefined &&
    (!Number.isInteger(repetitions) || repetitions < 0 || repetitions >= 65535)
  )
    throw new Error('This GIF loop count cannot be preserved as WebP.');
  return {
    durations: delays.map((delay) => {
      if (!Number.isInteger(delay) || delay < 0 || delay > 65535)
        throw new Error('Invalid GIF frame timing.');
      return delay <= 1 ? 100 : delay * 10;
    }),
    loop: repetitions === undefined ? 1 : repetitions === 0 ? 0 : repetitions + 1,
  };
}

export type PictureGifStep =
  | { kind: 'size'; width: number; height: number }
  | { kind: 'progress' }
  | {
      kind: 'frame';
      pixels: Uint8ClampedArray<ArrayBuffer>;
      width: number;
      height: number;
      duration: number;
    };

function invalid(): never {
  throw new Error('Unable to decode this GIF picture.');
}

function* lzw(
  readByte: () => number | undefined,
  minimum: number,
  count: number
): Generator<PictureGifStep, Uint8Array> {
  if (minimum < 2 || minimum > 8) invalid();
  const clear = 1 << minimum;
  const end = clear + 1;
  const prefix = new Uint16Array(4096);
  const suffix = new Uint8Array(4096);
  const stack = new Uint8Array(4096);
  const pixels = new Uint8Array(count);
  for (let i = 0; i < clear; i++) suffix[i] = i;
  let size = minimum + 1;
  let next = end + 1;
  let previous = -1;
  let first = 0;
  let bits = 0;
  let buffered = 0;
  let written = 0;
  let checkpoint = 0;
  let codes = 0;
  let started = false;

  function fillCodeBuffer() {
    while (buffered < size) {
      const value = readByte();
      if (value === undefined) invalid();
      bits |= value << buffered;
      buffered += 8;
    }
  }

  function writeCode(code: number) {
    let depth = 0;
    if (code === next && previous >= 0) {
      stack[depth++] = first;
      code = previous;
    } else if (code >= next) invalid();
    while (code >= clear) {
      if (depth >= 4095 || code >= next) invalid();
      stack[depth++] = suffix[code];
      code = prefix[code];
    }
    first = suffix[code];
    stack[depth++] = first;
    if (written + depth > count) invalid();
    while (depth) pixels[written++] = stack[--depth];
  }

  function addDictionaryEntry(code: number) {
    if (previous >= 0 && next < 4096) {
      prefix[next] = previous;
      suffix[next++] = first;
      if (next === 1 << size && size < 12) size++;
    }
    previous = code;
  }

  for (;;) {
    fillCodeBuffer();
    if (++codes === 8192) {
      codes = 0;
      yield { kind: 'progress' };
    }
    const code = bits & ((1 << size) - 1);
    bits >>>= size;
    buffered -= size;
    if (code === clear) {
      started = true;
      size = minimum + 1;
      next = end + 1;
      previous = -1;
      continue;
    }
    if (!started) invalid();
    if (code === end) {
      if (written !== count) invalid();
      return pixels;
    }
    writeCode(code);
    addDictionaryEntry(code);
    if (written - checkpoint >= 16384) {
      checkpoint = written;
      yield { kind: 'progress' };
    }
  }
}

/** Borrowed full-canvas pixels are valid until next(). Progress steps bound synchronous work.
 * Consumers yield at each step and close the iterator on cancellation to release frame memory.
 */
export function* decodePictureGif(
  bytes: Uint8Array,
  limits: PictureDecodedLimits,
  retainedPixelBytes: (width: number, height: number) => number = () => 0
): Generator<PictureGifStep, { loop: number; frameCount: number; animated: boolean }> {
  let offset = 0;
  const take = (length: number) => {
    if (offset + length > bytes.length) invalid();
    const result = bytes.subarray(offset, offset + length);
    offset += length;
    return result;
  };
  const byte = () => {
    if (offset >= bytes.length) invalid();
    return bytes[offset++];
  };
  const word = () => {
    const value = take(2);
    return value[0] | (value[1] << 8);
  };
  const text = (length: number) => String.fromCharCode(...take(length));
  function* blocks(captureLimit: number): Generator<PictureGifStep, Uint8Array> {
    const start = offset;
    let length = 0;
    let checkpoint = offset;
    for (let size = byte(); size; size = byte()) {
      if (offset + size > bytes.length) invalid();
      if (captureLimit !== 0) {
        length += size;
        if (length > captureLimit) invalid();
      }
      offset += size;
      if (offset - checkpoint >= 16384) {
        checkpoint = offset;
        yield { kind: 'progress' };
      }
    }
    const data = new Uint8Array(length);
    let position = 0;
    checkpoint = 0;
    for (let cursor = start; captureLimit !== 0 && bytes[cursor]; ) {
      const size = bytes[cursor++];
      for (let i = 0; i < size; i++) data[position++] = bytes[cursor++];
      if (position - checkpoint >= 16384) {
        checkpoint = position;
        yield { kind: 'progress' };
      }
    }
    return data;
  }
  function retainedLogicalScreenBytes(width: number, height: number): number {
    if (!width || !height) invalid();
    if (width * height > limits.maxPixels) throw new Error('This GIF exceeds the pixel limit.');
    const retainedBytes = retainedPixelBytes(width, height);
    if (!Number.isSafeInteger(retainedBytes) || retainedBytes < 0) invalid();
    if (width * height * 4 + retainedBytes > limits.maxDecodedBytes)
      throw new Error('This GIF exceeds the decoded byte limit.');
    return retainedBytes;
  }

  function readHeader() {
    if (!['GIF87a', 'GIF89a'].includes(text(6))) invalid();
    const width = word();
    const height = word();
    const retainedBytes = retainedLogicalScreenBytes(width, height);
    const flags = byte();
    const backgroundIndex = byte();
    const aspect = byte();
    if (aspect !== 0 && aspect !== 49)
      throw new Error('This GIF pixel aspect ratio cannot be preserved. Choose another picture.');
    const global = flags & 128 ? take(3 * (1 << ((flags & 7) + 1))) : undefined;
    if (global && backgroundIndex * 3 + 2 >= global.length) invalid();
    const background = global?.subarray(backgroundIndex * 3, backgroundIndex * 3 + 3);
    return { width, height, retainedBytes, global, background };
  }
  const { width, height, retainedBytes, global, background } = readHeader();
  yield { kind: 'size', width, height };
  const canvas = new Uint8ClampedArray(width * height * 4);
  function* restoreBackground(
    left: number,
    top: number,
    columns: number,
    rows: number,
    opaque: boolean
  ): Generator<PictureGifStep> {
    const color =
      opaque && background ? [background[0], background[1], background[2], 255] : [0, 0, 0, 0];
    let work = 0;
    for (let y = top; y < top + rows; y++) {
      for (let x = left; x < left + columns; x++) {
        const target = (y * width + x) * 4;
        canvas.set(color, target);
        if (++work === 16384) {
          work = 0;
          yield { kind: 'progress' };
        }
      }
    }
  }
  let repetitions: number | undefined;
  let frameCount = 0;
  let delay = 0;
  let disposal = 0;
  let transparent: number | undefined;

  function* readApplicationExtension(): Generator<PictureGifStep, void> {
    const application = text(byte());
    const declaresRepetitions = ['NETSCAPE2.0', 'ANIMEXTS1.0'].includes(application);
    const data = yield* blocks(declaresRepetitions ? 3 : 0);
    if (application === 'ICCRGBG1012')
      throw new Error('This GIF color profile cannot be normalized. Choose another picture.');
    if (declaresRepetitions) {
      if (data.length !== 3 || data[0] !== 1) invalid();
      repetitions = data[1] | (data[2] << 8);
      pictureAnimationTiming([], repetitions);
    }
  }

  function* readExtension(): Generator<PictureGifStep, void> {
    const label = byte();
    if (label === 0xf9) {
      if (byte() !== 4) invalid();
      const control = byte();
      if (control & 0xe2 || ((control >>> 2) & 7) > 3)
        throw new Error('This GIF frame control cannot be preserved.');
      disposal = (control >>> 2) & 7;
      delay = word();
      const index = byte();
      transparent = control & 1 ? index : undefined;
      if (byte() !== 0) invalid();
    } else if (label === 0xff) {
      yield* readApplicationExtension();
    } else if (label === 0x01)
      throw new Error('GIF text frames cannot be preserved. Choose another picture.');
    else yield* blocks(0);
  }

  function readFrameDescriptor() {
    const left = word();
    const top = word();
    const frameWidth = word();
    const frameHeight = word();
    const frameFlags = byte();
    if (
      !frameWidth ||
      !frameHeight ||
      left + frameWidth > width ||
      top + frameHeight > height ||
      frameFlags & 0x18
    )
      invalid();
    const palette = frameFlags & 128 ? take(3 * (1 << ((frameFlags & 7) + 1))) : global;
    if (!palette) invalid();
    if ((frameCount + 1) * width * height * 4 > limits.maxDecodedBytes)
      throw new Error('This GIF exceeds the decoded byte limit.');
    const framePixels = frameWidth * frameHeight;
    const snapshotBytes = disposal === 3 ? framePixels * 4 : 0;
    // LZW retains one index byte per frame pixel alongside the live RGBA buffers.
    if (canvas.byteLength + snapshotBytes + framePixels + retainedBytes > limits.maxDecodedBytes)
      throw new Error('This GIF exceeds the decoded byte limit.');
    return { left, top, frameWidth, frameHeight, frameFlags, palette, framePixels, snapshotBytes };
  }

  function* compositeFrame(
    {
      left,
      top,
      frameWidth,
      frameHeight,
      frameFlags,
      palette,
    }: ReturnType<typeof readFrameDescriptor>,
    indices: Uint8Array
  ): Generator<PictureGifStep, void> {
    const rows: number[] = [];
    if (frameFlags & 64) {
      for (const [start, step] of [
        [0, 8],
        [4, 8],
        [2, 4],
        [1, 2],
      ])
        for (let row = start; row < frameHeight; row += step) rows.push(row);
    }
    let work = 0;
    for (let row = 0; row < frameHeight; row++) {
      const y = frameFlags & 64 ? rows[row] : row;
      for (let x = 0; x < frameWidth; x++) {
        const index = indices[row * frameWidth + x];
        if (index !== transparent) {
          if (index * 3 + 2 >= palette.length) invalid();
          const target = ((top + y) * width + left + x) * 4;
          canvas[target] = palette[index * 3];
          canvas[target + 1] = palette[index * 3 + 1];
          canvas[target + 2] = palette[index * 3 + 2];
          canvas[target + 3] = 255;
        }
        if (++work === 16384) {
          work = 0;
          yield { kind: 'progress' };
        }
      }
    }
  }

  function* decodeFrame(): Generator<PictureGifStep, void> {
    const frame = readFrameDescriptor();
    const { left, top, frameWidth, frameHeight, framePixels, snapshotBytes } = frame;
    if (!frameCount && transparent === undefined && background)
      yield* restoreBackground(0, 0, width, height, true);
    const minimum = byte();
    let cursor = offset;
    let remaining = 0;
    // Validate and advance past every sub-block without retaining its contents.
    yield* blocks(0);
    const indices = yield* lzw(
      () => {
        if (!remaining) {
          remaining = bytes[cursor++];
          if (!remaining) return undefined;
        }
        remaining--;
        return bytes[cursor++];
      },
      minimum,
      framePixels
    );
    let saved: Uint8ClampedArray | undefined;
    if (disposal === 3) {
      saved = new Uint8ClampedArray(snapshotBytes);
      for (let y = 0; y < frameHeight; y++)
        for (let x = 0; x < frameWidth; x += 16384) {
          const start = ((top + y) * width + left + x) * 4;
          const length = Math.min(16384, frameWidth - x) * 4;
          saved.set(canvas.subarray(start, start + length), (y * frameWidth + x) * 4);
          yield { kind: 'progress' };
        }
    }
    yield* compositeFrame(frame, indices);
    frameCount++;
    yield {
      kind: 'frame',
      pixels: canvas,
      width,
      height,
      duration: pictureAnimationTiming([delay]).durations[0],
    };
    if (disposal === 2) {
      yield* restoreBackground(left, top, frameWidth, frameHeight, transparent === undefined);
    } else if (saved) {
      for (let y = 0; y < frameHeight; y++)
        for (let x = 0; x < frameWidth; x += 16384) {
          const start = (y * frameWidth + x) * 4;
          const length = Math.min(16384, frameWidth - x) * 4;
          canvas.set(saved.subarray(start, start + length), ((top + y) * width + left + x) * 4);
          yield { kind: 'progress' };
        }
    }
    delay = 0;
    disposal = 0;
    transparent = undefined;
  }

  for (;;) {
    yield { kind: 'progress' };
    const marker = byte();
    if (marker === 0x3b) {
      if (!frameCount || offset !== bytes.length) invalid();
      return {
        loop: pictureAnimationTiming([], repetitions).loop,
        frameCount,
        animated: frameCount > 1 || repetitions !== undefined,
      };
    }
    if (marker === 0x21) {
      yield* readExtension();
      continue;
    }
    if (marker !== 0x2c) invalid();
    yield* decodeFrame();
  }
}
