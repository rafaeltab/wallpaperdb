import type { PictureDimensions, PictureSelectionPolicy } from '../../index';
import { yieldPictureWork } from '../yield';
import {
  checkFormatAllowed,
  checkLocalDimensions,
  DamagedPicture,
  invalidLocal,
  type PictureBytes,
  profileTransfer,
  type SourceInspection,
  text,
  unsupportedHdr,
} from './shared';

const animatedWebpError =
  'Animated WebP pictures are not supported as an editor source. Choose a GIF to preserve animation.';

function uint24(view: DataView, offset: number) {
  return (
    view.getUint8(offset) + view.getUint8(offset + 1) * 256 + view.getUint8(offset + 2) * 65536
  );
}

async function checkWebpHdr(bytes: PictureBytes): Promise<SourceInspection | null> {
  try {
    if (text(await bytes.read(12, 4)) !== 'VP8X') return null;
    const chunk = await bytes.read(30, 8);
    if (text(chunk, 0, 4) !== 'ICCP') return null;
    return (await profileTransfer(bytes, 38, chunk.getUint32(4, true))) ? unsupportedHdr : null;
  } catch (cause) {
    if (cause instanceof DamagedPicture) return null;
    throw cause;
  }
}

async function readExtended(bytes: PictureBytes, start: number, length: number) {
  if (length !== 10 || start + 10 > bytes.size) return { animated: false, dimensions: null };
  const view = await bytes.readExact(start, 10);
  return {
    animated: Boolean(view.getUint8(0) & 2),
    dimensions: { width: uint24(view, 4) + 1, height: uint24(view, 7) + 1 },
  };
}

async function readLossless(
  bytes: PictureBytes,
  start: number,
  length: number
): Promise<PictureDimensions | null> {
  if (length < 5) return null;
  const view = await bytes.readExact(start, 5);
  if (view.getUint8(0) !== 47) return null;
  const bits = view.getUint32(1, true);
  return { width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 };
}

async function readLossy(
  bytes: PictureBytes,
  start: number,
  length: number
): Promise<PictureDimensions | null> {
  if (length < 10) return null;
  const view = await bytes.readExact(start, 10);
  if (view.getUint8(3) !== 157 || view.getUint8(4) !== 1 || view.getUint8(5) !== 42) return null;
  return {
    width: view.getUint16(6, true) & 0x3fff,
    height: view.getUint16(8, true) & 0x3fff,
  };
}

interface WebpState {
  hasImage: boolean;
  invalidContainer: boolean;
  dimensionError: SourceInspection | null;
}

async function inspectChunkDimensions(
  bytes: PictureBytes,
  state: WebpState,
  offset: number,
  type: string,
  length: number
): Promise<SourceInspection | null> {
  if (type === 'VP8X') {
    const extended = await readExtended(bytes, offset + 8, length);
    if (extended.animated) return invalidLocal(animatedWebpError);
    if (!extended.dimensions) state.invalidContainer = true;
    else state.dimensionError ??= checkLocalDimensions(extended.dimensions);
  } else if (type === 'VP8L' || type === 'VP8 ') {
    const dims = await (type === 'VP8L'
      ? readLossless(bytes, offset + 8, length)
      : readLossy(bytes, offset + 8, length));
    if (!dims) state.invalidContainer = true;
    else state.dimensionError ??= checkLocalDimensions(dims);
    state.hasImage = true;
  }
  return null;
}

async function hasLeadingAnimationFlag(bytes: PictureBytes): Promise<boolean> {
  if (bytes.size < 21) return false;
  const header = await bytes.read(12, 9);
  return text(header, 0, 4) === 'VP8X' && Boolean(header.getUint8(8) & 2);
}

async function validateWebpChunks(
  bytes: PictureBytes,
  signal: AbortSignal
): Promise<SourceInspection> {
  const riffSize = (await bytes.read(4, 4)).getUint32(0, true);
  const state: WebpState = { hasImage: false, invalidContainer: false, dimensionError: null };
  let chunks = 0;
  let offset = 12;
  while (offset + 8 <= bytes.size) {
    if (++chunks % 256 === 0) await yieldPictureWork(signal);
    const header = await bytes.readExact(offset, 8);
    const type = text(header, 0, 4);
    if (type === 'ANMF') return invalidLocal(animatedWebpError);
    const length = header.getUint32(4, true);
    const next = offset + 8 + length + (length % 2);
    if (next > bytes.size) return invalidLocal('Unable to decode this WebP picture.');
    const error = await inspectChunkDimensions(bytes, state, offset, type, length);
    if (error) return error;
    offset = next;
  }
  if (state.dimensionError) return state.dimensionError;
  if (
    riffSize + 8 !== bytes.size ||
    !state.hasImage ||
    state.invalidContainer ||
    offset !== bytes.size
  )
    return invalidLocal('Choose a picture with valid dimensions.');
  return { kind: 'local' };
}

export async function inspectWebp(
  bytes: PictureBytes,
  declaredType: string,
  policy: PictureSelectionPolicy,
  signal: AbortSignal,
  onLocalDecode?: () => void
): Promise<SourceInspection> {
  const hdr = await checkWebpHdr(bytes);
  if (hdr) return hdr;
  const format = checkFormatAllowed(declaredType, policy.acceptedSourceFormats);
  if (format) return format;
  onLocalDecode?.();
  signal.throwIfAborted();
  if (await hasLeadingAnimationFlag(bytes)) return invalidLocal(animatedWebpError);
  return validateWebpChunks(bytes, signal);
}
