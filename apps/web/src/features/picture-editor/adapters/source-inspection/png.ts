import type { PictureDimensions, PictureSelectionPolicy } from '../../index';
import {
  checkFormatAllowed,
  checkLocalDimensions,
  hdrTransfer,
  invalidLocal,
  type PictureBytes,
  pictureBytes,
  profileTransfer,
  type SourceInspection,
  text,
  unclearHdr,
  unsupportedHdr,
} from './shared';

const maxProfileBytes = 4 * 1024 * 1024;

/** Inflates an embedded profile up to a limit. A damaged one is ignored, as browsers do. */
async function inflate(compressed: DataView<ArrayBuffer>): Promise<Blob> {
  const chunks: BlobPart[] = [];
  const reader = new Blob([
    new Uint8Array(compressed.buffer, compressed.byteOffset, compressed.byteLength),
  ])
    .stream()
    .pipeThrough(new DecompressionStream('deflate'))
    .getReader();
  try {
    for (let size = 0; size < maxProfileBytes; ) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      size += value.byteLength;
    }
    void reader.cancel().catch(() => undefined);
  } catch {
    return new Blob();
  }
  return new Blob(chunks);
}

async function profileIsHdr(chunk: DataView<ArrayBuffer>, signal: AbortSignal): Promise<boolean> {
  const name = text(chunk, 0, Math.min(chunk.byteLength, 80)).split('\0', 1)[0];
  // W3C's early HDR PNG convention gives this name its meaning, whatever the profile holds.
  if (name === 'ITUR_2100_PQ_FULL') return true;
  const start = name.length + 2;
  if (start >= chunk.byteLength) return false;
  const profile = await inflate(
    new DataView(chunk.buffer, chunk.byteOffset + start, chunk.byteLength - start)
  );
  return Boolean(await profileTransfer(pictureBytes(profile, signal)));
}

async function colorRefusal(
  bytes: PictureBytes,
  type: string,
  start: number,
  length: number,
  signal: AbortSignal
): Promise<SourceInspection | null> {
  if (type !== 'cICP' && type !== 'iCCP') return null;
  if (type === 'cICP' && length !== 4) return unclearHdr;
  const content = await bytes.read(start, length);
  const hdr =
    type === 'cICP' ? hdrTransfer(content.getUint8(1)) : await profileIsHdr(content, signal);
  return hdr ? unsupportedHdr : null;
}

interface PngState {
  dimensions: PictureDimensions | null;
  mastering: boolean;
  seenIdat: boolean;
  animated: boolean;
  hasIend: boolean;
}

async function inspectPngChunk(
  bytes: PictureBytes,
  state: PngState,
  offset: number,
  type: string,
  length: number,
  signal: AbortSignal
): Promise<SourceInspection | null> {
  if (offset === 8 && type === 'IHDR' && length === 13) {
    const ihdr = await bytes.read(offset + 8, 8);
    state.dimensions = { width: ihdr.getUint32(0), height: ihdr.getUint32(4) };
  }
  if (!state.seenIdat) {
    if (type === 'IDAT') state.seenIdat = true;
    else {
      const color = await colorRefusal(bytes, type, offset + 8, length, signal);
      if (color) return color;
      if (type === 'mDCV' || type === 'cLLI') state.mastering = true;
    }
  }
  if (type === 'acTL') state.animated = true;
  if (type === 'IEND') state.hasIend = true;
  return null;
}

function finalizePng(
  state: PngState,
  declaredType: string,
  policy: PictureSelectionPolicy
): SourceInspection {
  // HDR brightness limits without an HDR transfer contradict each other.
  if (state.mastering) return unclearHdr;
  const format = checkFormatAllowed(declaredType, policy.acceptedSourceFormats);
  if (format) return format;
  if (state.animated)
    return invalidLocal(
      'Animated PNG pictures are not supported as an editor source. Choose a GIF to preserve animation.'
    );
  if (!state.hasIend) return invalidLocal('Choose a valid PNG picture.');
  return checkLocalDimensions(state.dimensions) ?? { kind: 'local' };
}

/** Inspects PNG chunks in one pass for HDR color chunks, animation, IHDR dimensions, and IEND. */
export async function inspectPng(
  bytes: PictureBytes,
  declaredType: string,
  policy: PictureSelectionPolicy,
  signal: AbortSignal
): Promise<SourceInspection> {
  const state: PngState = {
    dimensions: null,
    mastering: false,
    seenIdat: false,
    animated: false,
    hasIend: false,
  };
  for (let offset = 8; offset + 12 <= bytes.size; ) {
    const header = await (state.seenIdat ? bytes.readExact(offset, 8) : bytes.read(offset, 8));
    const length = header.getUint32(0);
    const type = text(header, 4, 4);
    if (offset + 12 + length > bytes.size) break;
    const refusal = await inspectPngChunk(bytes, state, offset, type, length, signal);
    if (refusal) return refusal;
    offset += 12 + length;
    if (state.hasIend) break;
  }
  return finalizePng(state, declaredType, policy);
}
