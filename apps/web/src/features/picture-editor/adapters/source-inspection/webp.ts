import type { PictureDimensions, PictureSelectionPolicy } from '../../index';
import { yieldPictureWork } from '../yield';
import {
  checkFormatAllowed,
  checkLocalDimensions,
  invalidLocal,
  type PictureBytes,
  profileTransfer,
  type SourceInspection,
  text,
  unsupportedHdr,
} from './shared';

const animatedWebpRefusal =
  'Animated WebP pictures are not supported as an editor source. Choose a GIF to preserve animation.';

function uint24(view: DataView, offset: number) {
  return (
    view.getUint8(offset) + view.getUint8(offset + 1) * 256 + view.getUint8(offset + 2) * 65536
  );
}

async function readExtended(bytes: PictureBytes, start: number, length: number) {
  if (length === 10 && start + 10 <= bytes.size) {
    const view = await bytes.read(start, 10);
    return {
      animated: Boolean(view.getUint8(0) & 2),
      dimensions: { width: uint24(view, 4) + 1, height: uint24(view, 7) + 1 },
      valid: true,
    };
  }
  const animated =
    start + 1 <= bytes.size ? Boolean((await bytes.read(start, 1)).getUint8(0) & 2) : false;
  return { animated, dimensions: null, valid: false };
}

async function readLossless(
  bytes: PictureBytes,
  start: number,
  length: number
): Promise<PictureDimensions | null> {
  if (length < 5) return null;
  const view = await bytes.read(start, 5);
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
  const view = await bytes.read(start, 10);
  if (view.getUint8(3) !== 157 || view.getUint8(4) !== 1 || view.getUint8(5) !== 42) return null;
  return {
    width: view.getUint16(6, true) & 0x3fff,
    height: view.getUint16(8, true) & 0x3fff,
  };
}

interface WebpState {
  animated: boolean;
  truncated: boolean;
  hasImage: boolean;
  invalidContainer: boolean;
  dimensionRefusal: SourceInspection | null;
}

async function inspectWebpChunk(
  bytes: PictureBytes,
  state: WebpState,
  offset: number,
  type: string,
  length: number
): Promise<SourceInspection | null> {
  if (type === 'ICCP' && !state.hasImage && (await profileTransfer(bytes, offset + 8, length)))
    return unsupportedHdr;
  if (type === 'ANMF') state.animated = true;
  else if (type === 'VP8L' || type === 'VP8 ') {
    const dims = await (type === 'VP8L'
      ? readLossless(bytes, offset + 8, length)
      : readLossy(bytes, offset + 8, length));
    if (!dims) state.invalidContainer = true;
    else state.dimensionRefusal ??= checkLocalDimensions(dims);
    state.hasImage = true;
  }
  return null;
}

function finalizeWebp(
  state: WebpState,
  riffSize: number,
  fileSize: number,
  declaredType: string,
  policy: PictureSelectionPolicy
): SourceInspection {
  const format = checkFormatAllowed(declaredType, policy.acceptedSourceFormats);
  if (format) return format;
  if (state.animated) return invalidLocal(animatedWebpRefusal);
  if (state.truncated) return invalidLocal('Unable to decode this WebP picture.');
  if (riffSize + 8 !== fileSize || !state.hasImage || state.invalidContainer)
    return invalidLocal('Choose a picture with valid dimensions.');
  return state.dimensionRefusal ?? { kind: 'local' };
}

export async function inspectWebp(
  bytes: PictureBytes,
  declaredType: string,
  policy: PictureSelectionPolicy,
  signal: AbortSignal
): Promise<SourceInspection> {
  const riffSize = (await bytes.read(4, 4)).getUint32(0, true);
  const state: WebpState = {
    animated: false,
    truncated: false,
    hasImage: false,
    invalidContainer: false,
    dimensionRefusal: null,
  };
  let chunks = 0;
  let offset = 12;
  while (offset + 8 <= bytes.size) {
    if (++chunks % 256 === 0) await yieldPictureWork(signal);
    const header = await (state.hasImage ? bytes.readExact(offset, 8) : bytes.read(offset, 8));
    const type = text(header, 0, 4);
    const length = header.getUint32(4, true);
    const next = offset + 8 + length + (length % 2);
    if (offset === 12 && type === 'VP8X') {
      const extended = await readExtended(bytes, offset + 8, length);
      state.animated ||= extended.animated;
      if (!extended.valid) state.invalidContainer = true;
      else state.dimensionRefusal ??= checkLocalDimensions(extended.dimensions);
    }
    if (next > bytes.size) {
      state.truncated = true;
      break;
    }
    const refusal = await inspectWebpChunk(bytes, state, offset, type, length);
    if (refusal) return refusal;
    offset = next;
  }
  if (!state.truncated && offset !== bytes.size) state.invalidContainer = true;
  return finalizeWebp(state, riffSize, bytes.size, declaredType, policy);
}
