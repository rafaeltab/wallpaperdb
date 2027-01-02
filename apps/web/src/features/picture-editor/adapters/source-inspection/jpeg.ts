import type { HdrPictureModel, PictureDimensions, PictureSelectionPolicy } from '../../index';
import {
  checkFormatAllowed,
  checkHdrAdmission,
  checkHdrExtent,
  checkLocalDimensions,
  DamagedPicture,
  invalidLocal,
  type PictureBytes,
  pictureBytes,
  profileTransfer,
  refused,
  type SourceInspection,
  text,
  UnclearRange,
  unclearHdr,
  unsupportedHdr,
} from './shared';

type GainMap = 'android' | 'old-apple' | 'new-apple';

const isoHeader = 'urn:iso:std:iso:ts:21496:-1\0';
const xmpHeaders = ['http://ns.adobe.com/xap/1.0/\0', 'http://ns.adobe.com/xmp/extension/\0'];
const sofMarkers = new Set([192, 193, 194, 195, 197, 198, 199, 201, 202, 203, 205, 206, 207]);

function declares(xmp: string, namespace: string): boolean {
  return new RegExp(`xmlns(?::[\\w.-]+)?\\s*=\\s*(['"])${namespace}\\1`).test(xmp);
}

function xmpGainMap(xmp: string): GainMap | null {
  if (declares(xmp, 'http://ns\\.adobe\\.com/hdr-gain-map/1\\.0/')) return 'android';
  if (
    !declares(xmp, 'http://ns\\.apple\\.com/HDRGainMap/1\\.0/') &&
    !declares(xmp, 'urn:com:apple:photo:2020:aux:hdrgainmap')
  )
    return null;
  // Older iPhones keep the headroom in their camera notes instead.
  return xmp.includes('HDRGainMapHeadroom') ? 'new-apple' : 'old-apple';
}

function declaredGainMap(marker: number, payload: DataView): GainMap | null {
  const start = text(payload, 0, Math.min(payload.byteLength, 40));
  if (marker === 0xe2) return start.startsWith(isoHeader) ? 'android' : null;
  if (marker !== 0xe1 || !xmpHeaders.some((header) => start.startsWith(header))) return null;
  return xmpGainMap(new TextDecoder().decode(payload));
}

interface JpegHeader {
  readonly gainMaps: Set<GainMap>;
  /** The index of further pictures in the file. Its offsets are relative to `start`. */
  pictures: { readonly start: number; readonly length: number } | null;
  readonly profile: Uint8Array<ArrayBuffer>[];
  dimensions: PictureDimensions | null;
  sawSof: boolean;
}

function readMetadata(
  header: JpegHeader,
  marker: number,
  payload: DataView<ArrayBuffer>,
  offset: number
) {
  const gainMap = declaredGainMap(marker, payload);
  if (gainMap) header.gainMaps.add(gainMap);
  if (marker !== 0xe2) return;
  const name = text(payload, 0, Math.min(payload.byteLength, 12));
  if (name.startsWith('MPF\0'))
    header.pictures ??= { start: offset + 4, length: payload.byteLength - 4 };
  // The chunk number and count follow the name.
  if (name === 'ICC_PROFILE\0')
    header.profile.push(
      new Uint8Array(payload.buffer, payload.byteOffset).slice(14, payload.byteLength)
    );
}

function isStandaloneMarker(marker: number, entropy: boolean): boolean {
  return (marker === 0 && entropy) || marker === 1 || (marker >= 208 && marker <= 215);
}

async function readSegmentPayload(
  bytes: PictureBytes,
  header: JpegHeader,
  marker: number,
  offset: number,
  length: number,
  extractDimensions: boolean
) {
  if (marker === 0xe1 || marker === 0xe2) {
    readMetadata(header, marker, await bytes.read(offset + 4, length - 2), offset + 4);
  } else if (extractDimensions && !header.sawSof && sofMarkers.has(marker)) {
    header.sawSof = true;
    if (length >= 8) {
      const frame = await bytes.read(offset + 4, 5);
      header.dimensions = { width: frame.getUint16(3), height: frame.getUint16(1) };
    }
  }
}

async function nextHeaderMarker(bytes: PictureBytes, from: number) {
  let offset = from;
  for (;;) {
    const start = await bytes.read(offset, 2);
    if (start.getUint8(0) !== 0xff) throw new DamagedPicture();
    const marker = start.getUint8(1);
    if (marker === 0xff) {
      offset++;
      continue;
    }
    return { marker, offset };
  }
}

async function readSegmentLength(bytes: PictureBytes, marker: number, offset: number) {
  if (marker === 0xd8 || marker === 0) throw new DamagedPicture();
  const length = (await bytes.read(offset + 2, 2)).getUint16(0);
  if (length < 2 || offset + 2 + length > bytes.size) throw new DamagedPicture();
  return length;
}

/** Reads JPEG segments up to SOS or EOI in one pass, extracting metadata and SOF dimensions. */
async function readHeader(bytes: PictureBytes, position: number, extractDimensions: boolean) {
  const header: JpegHeader = {
    gainMaps: new Set(),
    pictures: null,
    profile: [],
    dimensions: null,
    sawSof: false,
  };
  try {
    for (let offset = position + 2; ; ) {
      const next = await nextHeaderMarker(bytes, offset);
      offset = next.offset;
      if (next.marker === 0xd9) return { ...header, stop: 'eoi' as const, stopOffset: offset + 2 };
      if (next.marker === 0xda && !extractDimensions)
        return { ...header, stop: 'sos' as const, stopOffset: 0 };
      if (isStandaloneMarker(next.marker, false)) {
        offset += 2;
        continue;
      }
      const length = await readSegmentLength(bytes, next.marker, offset);
      if (next.marker === 0xda)
        return { ...header, stop: 'sos' as const, stopOffset: offset + 2 + length };
      await readSegmentPayload(bytes, header, next.marker, offset, length, extractDimensions);
      offset += 2 + length;
    }
  } catch (cause) {
    if (!(cause instanceof DamagedPicture)) throw cause;
    return { ...header, stop: 'damaged' as const, stopOffset: 0 };
  }
}

interface OtherPicture {
  readonly position: number;
  readonly type: number;
}

const gainMapType = 0x050000;

/** The other pictures in the file, from CIPA DC-007's index. */
async function otherPictures(
  bytes: PictureBytes,
  { start, length }: NonNullable<JpegHeader['pictures']>
): Promise<OtherPicture[]> {
  const index = await bytes.read(start, length);
  const at = (offset: number, size: number) => {
    if (offset + size > length) throw new DamagedPicture();
    return offset;
  };
  const order = text(index, at(0, 8), 4);
  const little = order === 'II*\0';
  if (!little && order !== 'MM\0*') throw new DamagedPicture();
  const directory = index.getUint32(4, little);
  const entries = index.getUint16(at(directory, 2), little);
  for (let entry = 0; entry < entries; entry++) {
    const field = at(directory + 2 + entry * 12, 12);
    if (index.getUint16(field, little) !== 0xb002) continue;
    const size = index.getUint32(field + 4, little);
    const list = at(index.getUint32(field + 8, little), size);
    const pictures: OtherPicture[] = [];
    for (let picture = list; picture + 16 <= list + size; picture += 16) {
      const offset = index.getUint32(picture + 8, little);
      const type = index.getUint32(picture, little) & 0xffffff;
      // Cameras add preview pictures, which say nothing about the first picture's range.
      const preview = type >>> 16 === 1;
      if (offset !== 0 && !preview) pictures.push({ position: start + offset, type });
    }
    return pictures;
  }
  throw new DamagedPicture();
}

async function attachedGainMaps(bytes: PictureBytes, pictures: JpegHeader['pictures']) {
  const found = new Set<GainMap>();
  if (!pictures) return found;
  for (const { position, type } of await otherPictures(bytes, pictures)) {
    if ((await bytes.read(position, 2)).getUint16(0) !== 0xffd8) throw new DamagedPicture();
    const { gainMaps, stop } = await readHeader(bytes, position, false);
    if (stop === 'damaged') throw new DamagedPicture();
    if (type === gainMapType && gainMaps.size === 0) throw new UnclearRange();
    for (const gainMap of gainMaps) found.add(gainMap);
  }
  return found;
}

/** Android and ISO name the gain map in both pictures, Apple only in the gain map itself. */
function gainMapResult(
  first: Set<GainMap>,
  attached: Set<GainMap>
): HdrPictureModel | 'unclear' | null {
  if (first.has('android') && attached.has('android')) return 'android-gain-map-jpeg';
  if (!first.has('android')) {
    if (attached.has('new-apple')) return 'new-apple-gain-map-jpeg';
    if (attached.has('old-apple')) return 'old-apple-gain-map-jpeg';
  }
  return first.size + attached.size > 0 ? 'unclear' : null;
}

async function readEntropySegmentEnd(
  bytes: PictureBytes,
  marker: number,
  offset: number
): Promise<number> {
  if (marker === 0xd8 || marker === 0 || offset + 2 > bytes.size) return -1;
  const length = (await bytes.read(offset, 2)).getUint16(0);
  return length < 2 || offset + length > bytes.size ? -1 : offset + length;
}

/** Continues from SOS through entropy data to EOI, refusing truncated JPEGs. */
async function hasEndOfImage(bytes: PictureBytes, from: number): Promise<boolean> {
  let offset = from;
  while (offset < bytes.size) {
    offset = await bytes.findByte(0xff, offset);
    if (offset === -1 || offset + 2 > bytes.size) return false;
    const marker = (await bytes.read(offset, 2)).getUint8(1);
    if (marker === 0xff) {
      offset++;
      continue;
    }
    offset += 2;
    if (marker === 0xd9) return true;
    if (isStandaloneMarker(marker, true)) continue;
    offset = await readEntropySegmentEnd(bytes, marker, offset);
    if (offset === -1) return false;
  }
  return false;
}

function inspectGainMapJpeg(
  model: HdrPictureModel,
  fileSize: number,
  dimensions: PictureDimensions | null,
  temporaryInput: PictureSelectionPolicy['temporaryInput']
): SourceInspection {
  const admission = checkHdrAdmission(model, fileSize, temporaryInput);
  if (admission) return admission;
  if (!dimensions || dimensions.width <= 0 || dimensions.height <= 0)
    return refused('Unable to open this picture. Choose it again.');
  const limits = { ...temporaryInput, maxPixels: temporaryInput.maxGainMapPixels };
  return checkHdrExtent(dimensions.width * dimensions.height, 1, limits) ?? { kind: 'hdr' };
}

export async function inspectJpeg(
  bytes: PictureBytes,
  declaredType: string,
  policy: PictureSelectionPolicy,
  signal: AbortSignal,
  onLocalDecode?: () => void
): Promise<SourceInspection> {
  const header = await readHeader(bytes, 0, true);
  const gainMap = gainMapResult(header.gainMaps, await attachedGainMaps(bytes, header.pictures));
  if (gainMap === 'unclear') return unclearHdr;
  if (gainMap)
    return inspectGainMapJpeg(gainMap, bytes.size, header.dimensions, policy.temporaryInput);
  if (await profileTransfer(pictureBytes(new Blob(header.profile), signal))) return unsupportedHdr;
  const format = checkFormatAllowed(declaredType, policy.acceptedSourceFormats);
  if (format) return format;
  onLocalDecode?.();
  signal.throwIfAborted();
  const dimensions = checkLocalDimensions(header.dimensions);
  if (dimensions) return dimensions;
  if (header.stop === 'eoi') return { kind: 'local' };
  if (header.stop === 'damaged' || !(await hasEndOfImage(bytes, header.stopOffset)))
    return invalidLocal('Choose a valid JPEG picture.');
  return { kind: 'local' };
}
