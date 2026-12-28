import type { HdrPictureModel, PictureDimensions, PictureSelectionPolicy } from '../../index';

/** The file ends early or a length in it points outside its container. */
export class DamagedPicture extends Error {}

/** The file states a range, but not one that can be understood. */
export class UnclearRange extends Error {}

/** The browser could not read bytes from the chosen file. */
export class ReadFailure extends Error {}

export interface PictureBytes {
  readonly size: number;
  peek(length: number): Promise<DataView<ArrayBuffer>>;
  read(offset: number, length: number): Promise<DataView<ArrayBuffer>>;
  readExact(offset: number, length: number): Promise<DataView<ArrayBuffer>>;
  findByte(byte: number, from: number): Promise<number>;
}

export type HdrTransfer = 'pq' | 'hlg';

export type SourceInspection =
  | { readonly kind: 'local' }
  | { readonly kind: 'hdr' }
  | { readonly kind: 'refused'; readonly refusal: string }
  | { readonly kind: 'error'; readonly error: string; readonly retryable?: boolean };

export const refused = (refusal: string): SourceInspection => ({ kind: 'refused', refusal });

export const invalidLocal = (error: string): SourceInspection => ({
  kind: 'error',
  error,
  retryable: true,
});

export const unsupportedHdr = refused(
  'This kind of HDR picture is not supported. Choose another picture.'
);
export const unclearHdr = refused(
  'Unable to tell whether this picture is HDR, because its color information is damaged or contradictory. Choose another picture.'
);
export const heicRefusal = refused('HEIC pictures are not supported. Choose another picture.');

const units = new Intl.NumberFormat('en', { maximumFractionDigits: 1 });
const windowSize = 65536;

/** Reads small ranges of a file through one window, so a large file is never loaded whole. */
export function pictureBytes(file: Blob, signal: AbortSignal): PictureBytes {
  let window = new ArrayBuffer(0);
  let windowBytes = new Uint8Array(0);
  let start = 0;
  async function load(offset: number, length: number) {
    signal.throwIfAborted();
    if (offset < start || offset + length > start + window.byteLength) {
      try {
        window = await file.slice(offset, offset + Math.max(length, windowSize)).arrayBuffer();
      } catch (cause) {
        if (signal.aborted) throw cause;
        throw new ReadFailure('Unable to read picture bytes.', { cause });
      }
      windowBytes = new Uint8Array(window);
      start = offset;
      signal.throwIfAborted();
    }
  }
  return {
    size: file.size,
    async peek(length) {
      signal.throwIfAborted();
      const target = Math.min(file.size, length);
      if (target === 0) return new DataView(new ArrayBuffer(0));
      await load(0, target);
      return new DataView(window, 0, Math.min(target, window.byteLength));
    },
    async read(offset, length) {
      signal.throwIfAborted();
      if (offset + length > file.size) throw new DamagedPicture();
      await load(offset, length);
      if (offset - start + length > window.byteLength) throw new DamagedPicture();
      return new DataView(window, offset - start, length);
    },
    async readExact(offset, length) {
      signal.throwIfAborted();
      if (offset + length > file.size) throw new DamagedPicture();
      if (offset >= start && offset + length <= start + window.byteLength)
        return new DataView(window, offset - start, length);
      let slice: ArrayBuffer;
      try {
        slice = await file.slice(offset, offset + length).arrayBuffer();
      } catch (cause) {
        if (signal.aborted) throw cause;
        throw new ReadFailure('Unable to read picture bytes.', { cause });
      }
      signal.throwIfAborted();
      if (slice.byteLength < length) throw new DamagedPicture();
      return new DataView(slice);
    },
    async findByte(byte, from) {
      for (let offset = from; offset < file.size; ) {
        await load(offset, 1);
        const index = windowBytes.indexOf(byte, offset - start);
        if (index !== -1) return start + index;
        const next = start + windowBytes.length;
        if (next <= offset) return -1;
        offset = next;
      }
      return -1;
    },
  };
}

export function text(view: DataView, offset = 0, length = view.byteLength - offset): string {
  let result = '';
  for (let index = 0; index < length; index++)
    result += String.fromCharCode(view.getUint8(offset + index));
  return result;
}

/** H.273 transfer characteristics: SMPTE ST 2084 and ARIB STD-B67. */
export function hdrTransfer(code: number): HdrTransfer | null {
  if (code === 16) return 'pq';
  return code === 18 ? 'hlg' : null;
}

/** The HDR transfer an ICC profile states in its `cicp` tag. */
export async function profileTransfer(
  bytes: PictureBytes,
  start = 0,
  size = bytes.size
): Promise<HdrTransfer | null> {
  if (size < 132) return null;
  const count = (await bytes.read(start + 128, 4)).getUint32(0);
  for (let index = 0; index < count && 144 + index * 12 <= size; index++) {
    const tag = await bytes.read(start + 132 + index * 12, 12);
    if (text(tag, 0, 4) !== 'cicp') continue;
    const offset = tag.getUint32(4);
    if (offset + 10 > size) throw new UnclearRange();
    // Type, reserved, primaries, transfer.
    return hdrTransfer((await bytes.read(start + offset, 10)).getUint8(9));
  }
  return null;
}

export function checkHdrAdmission(
  model: HdrPictureModel,
  fileSize: number,
  { models, maxBytes }: PictureSelectionPolicy['temporaryInput']
): SourceInspection | null {
  if (!models.includes(model))
    return refused(
      'Profile pictures do not support this kind of HDR picture yet. Choose another picture.'
    );
  if (fileSize > maxBytes)
    return refused(
      `This HDR picture is larger than ${units.format(maxBytes / 1048576)} MiB. Choose a smaller picture.`
    );
  return null;
}

export function checkHdrExtent(
  pixels: number,
  frames: number,
  { maxPixels, animation }: PictureSelectionPolicy['temporaryInput']
): SourceInspection | null {
  if (pixels > maxPixels)
    return refused(
      `This HDR picture has more than ${Math.floor(maxPixels / 1_000_000)} million pixels. Choose a smaller picture.`
    );
  if (frames > 1 && (frames > animation.maxFrames || frames * pixels > animation.maxPixels))
    return refused(
      `This HDR animation is too long or too large: ${frames} frames of ${(pixels / 1_000_000).toFixed(1)} million pixels. Choose a shorter or smaller one.`
    );
  return null;
}

export function checkFormatAllowed(
  declaredType: string,
  acceptedSourceFormats: readonly string[]
): SourceInspection | null {
  if (acceptedSourceFormats.includes(declaredType)) return null;
  const list = new Intl.ListFormat('en', { type: 'disjunction' }).format(
    acceptedSourceFormats.map((format) =>
      format === 'image/webp' ? 'WebP' : format.replace('image/', '').toUpperCase()
    )
  );
  return { kind: 'error', error: `Choose a ${list} picture.` };
}

export function checkLocalDimensions(
  dimensions: PictureDimensions | null
): SourceInspection | null {
  if (!dimensions?.width || !dimensions.height)
    return invalidLocal('Choose a picture with valid dimensions.');
  // Bound static browser decoding to 20,000 px per side and 100 MP before canonical reduction.
  if (dimensions.width > 20000 || dimensions.height > 20000)
    return invalidLocal('Picture exceeds 20,000 pixels per side. Choose a smaller picture.');
  if (dimensions.width * dimensions.height > 100_000_000)
    return invalidLocal('Picture exceeds 100 million pixels. Choose a smaller picture.');
  return null;
}
