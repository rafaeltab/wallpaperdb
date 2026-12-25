import type { RecognizedPicture } from '../../index';
import { DamagedPicture, type PictureBytes, pictureBytes, text, UnclearRange } from './bytes';
import { profileTransfer } from './color';

type GainMap = 'android' | 'old-apple' | 'new-apple';

const isoHeader = 'urn:iso:std:iso:ts:21496:-1\0';
const xmpHeaders = ['http://ns.adobe.com/xap/1.0/\0', 'http://ns.adobe.com/xmp/extension/\0'];

/** Asks for the namespace declaration, because a caption may mention the same address. */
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

/** The gain-map format that one APP segment declares. */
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

/** Stops at the compressed pixels, because decoders ignore metadata after them. */
async function readHeader(bytes: PictureBytes, position: number) {
  const header: JpegHeader = { gainMaps: new Set(), pictures: null, profile: [] };
  try {
    for (let offset = position + 2; ; ) {
      const start = await bytes.read(offset, 2);
      const marker = start.getUint8(1);
      if (start.getUint8(0) !== 0xff) throw new DamagedPicture();
      if (marker === 0xda || marker === 0xd9) return { ...header, complete: true };
      // Any number of fill bytes may precede a marker.
      if (marker === 0xff) {
        offset++;
        continue;
      }
      const length = (await bytes.read(offset + 2, 2)).getUint16(0);
      if (length < 2) throw new DamagedPicture();
      if (marker === 0xe1 || marker === 0xe2)
        readMetadata(header, marker, await bytes.read(offset + 4, length - 2), offset + 4);
      offset += 2 + length;
    }
  } catch (cause) {
    if (!(cause instanceof DamagedPicture)) throw cause;
    return { ...header, complete: false };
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
    const { gainMaps, complete } = await readHeader(bytes, position);
    if (!complete) throw new DamagedPicture();
    if (type === gainMapType && gainMaps.size === 0) throw new UnclearRange();
    for (const gainMap of gainMaps) found.add(gainMap);
  }
  return found;
}

/** Android and ISO name the gain map in both pictures, Apple only in the gain map itself. */
function gainMapModel(first: Set<GainMap>, attached: Set<GainMap>): RecognizedPicture | null {
  if (first.has('android') && attached.has('android'))
    return { kind: 'hdr', model: 'android-gain-map-jpeg' };
  if (!first.has('android')) {
    if (attached.has('new-apple')) return { kind: 'hdr', model: 'new-apple-gain-map-jpeg' };
    if (attached.has('old-apple')) return { kind: 'hdr', model: 'old-apple-gain-map-jpeg' };
  }
  return first.size + attached.size > 0 ? { kind: 'refused', reason: 'unclear' } : null;
}

export async function recognizeJpeg(
  bytes: PictureBytes,
  signal: AbortSignal
): Promise<RecognizedPicture> {
  const { gainMaps, pictures, profile } = await readHeader(bytes, 0);
  const gainMap = gainMapModel(gainMaps, await attachedGainMaps(bytes, pictures));
  if (gainMap) return gainMap;
  return (await profileTransfer(pictureBytes(new Blob(profile), signal)))
    ? { kind: 'refused', reason: 'unsupported-hdr' }
    : { kind: 'sdr' };
}
