import type { PictureDimensions, PictureSelectionPolicy } from '../../index';
import {
  checkFormatAllowed,
  checkLocalDimensions,
  DamagedPicture,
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
const animatedPngError =
  'Animated PNG pictures are not supported as an editor source. Choose a GIF to preserve animation.';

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

interface PreIdatScan {
  dimensions: PictureDimensions | null;
  mastering: boolean;
  animated: boolean;
  hasIend: boolean;
  resumeOffset: number;
  refusal: SourceInspection | null;
}

async function inspectPreIdatChunk(
  bytes: PictureBytes,
  scan: PreIdatScan,
  offset: number,
  type: string,
  length: number,
  signal: AbortSignal
): Promise<boolean> {
  if (offset === 8 && type === 'IHDR' && length === 13 && offset + 12 + length <= bytes.size) {
    const ihdr = await bytes.read(offset + 8, 8);
    scan.dimensions = { width: ihdr.getUint32(0), height: ihdr.getUint32(4) };
  }
  const color = await colorRefusal(bytes, type, offset + 8, length, signal);
  if (color) {
    scan.refusal = color;
    return true;
  }
  if (type === 'mDCV' || type === 'cLLI') scan.mastering = true;
  if (type === 'acTL' && offset + 12 + length <= bytes.size) scan.animated = true;
  return false;
}

async function scanPreIdat(bytes: PictureBytes, signal: AbortSignal): Promise<PreIdatScan> {
  const scan: PreIdatScan = {
    dimensions: null,
    mastering: false,
    animated: false,
    hasIend: false,
    resumeOffset: bytes.size,
    refusal: null,
  };
  try {
    for (let offset = 8; ; ) {
      const header = await bytes.read(offset, 8);
      const length = header.getUint32(0);
      const type = text(header, 4, 4);
      if (type === 'IDAT' || type === 'IEND') {
        scan.resumeOffset = offset;
        break;
      }
      if (await inspectPreIdatChunk(bytes, scan, offset, type, length, signal)) return scan;
      offset += 12 + length;
    }
  } catch (cause) {
    if (!(cause instanceof DamagedPicture)) throw cause;
  }
  return scan;
}

async function scanRemainingPng(
  bytes: PictureBytes,
  from: number
): Promise<{ animated: boolean; hasIend: boolean }> {
  for (let offset = from; offset + 12 <= bytes.size; ) {
    const header = await bytes.readExact(offset, 8);
    const length = header.getUint32(0);
    const type = text(header, 4, 4);
    if (offset + 12 + length > bytes.size) break;
    if (type === 'acTL') return { animated: true, hasIend: false };
    offset += 12 + length;
    if (type === 'IEND') return { animated: false, hasIend: true };
  }
  return { animated: false, hasIend: false };
}

export async function inspectPng(
  bytes: PictureBytes,
  declaredType: string,
  policy: PictureSelectionPolicy,
  signal: AbortSignal,
  onLocalDecode?: () => void
): Promise<SourceInspection> {
  const pre = await scanPreIdat(bytes, signal);
  if (pre.refusal) return pre.refusal;
  // HDR brightness limits without an HDR transfer contradict each other.
  if (pre.mastering) return unclearHdr;
  const format = checkFormatAllowed(declaredType, policy.acceptedSourceFormats);
  if (format) return format;
  onLocalDecode?.();
  signal.throwIfAborted();
  if (pre.animated) return invalidLocal(animatedPngError);
  const tail = await scanRemainingPng(bytes, pre.resumeOffset);
  if (tail.animated) return invalidLocal(animatedPngError);
  if (!tail.hasIend) return invalidLocal('Choose a valid PNG picture.');
  return checkLocalDimensions(pre.dimensions) ?? { kind: 'local' };
}
