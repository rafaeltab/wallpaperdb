import type { HdrPictureModel, PictureSelectionPolicy } from '../../index';
import {
  checkHdrAdmission,
  checkHdrExtent,
  DamagedPicture,
  type HdrTransfer,
  hdrTransfer,
  heicRefusal,
  type PictureBytes,
  profileTransfer,
  refused,
  type SourceInspection,
  text,
  unsupportedHdr,
} from './shared';

const heicBrands = ['heic', 'heix', 'heim', 'heis', 'hevc', 'hevx', 'hevm', 'hevs', 'mif1', 'msf1'];

interface Box {
  readonly type: string;
  /** Where the content starts, after the box header. */
  readonly start: number;
  readonly end: number;
}

/** Lists the boxes of an ISO base media container without reading their content. */
async function boxes(bytes: PictureBytes, start: number, end: number): Promise<Box[]> {
  const found: Box[] = [];
  for (let offset = start; offset < end; ) {
    const header = await bytes.read(offset, 8);
    let content = offset + 8;
    let size = header.getUint32(0);
    if (size === 0) size = end - offset;
    if (size === 1) {
      size = Number((await bytes.read(content, 8)).getBigUint64(0));
      content += 8;
    }
    if (offset + size > end || offset + size < content) throw new DamagedPicture();
    found.push({ type: text(header, 4, 4), start: content, end: offset + size });
    offset += size;
  }
  return found;
}

const named = (list: readonly Box[], type: string) => list.find((box) => box.type === type);

/** The boxes at a path below `list`. Only `meta` precedes its children with a version. */
async function descend(bytes: PictureBytes, list: readonly Box[], ...path: string[]) {
  let children = list;
  for (const type of path) {
    const box = named(children, type);
    if (!box) throw new DamagedPicture();
    children = await boxes(bytes, box.start + (type === 'meta' ? 4 : 0), box.end);
  }
  return children;
}

type Range = 'sdr' | HdrTransfer;

/** What a picture's color boxes state together, or null when it has none. */
async function statedRange(bytes: PictureBytes, properties: readonly Box[]) {
  const ranges = new Set<Range>();
  for (const { start, end } of properties.filter((box) => box.type === 'colr')) {
    const type = text(await bytes.read(start, 4));
    if (type === 'nclx')
      ranges.add(hdrTransfer((await bytes.read(start + 6, 2)).getUint16(0)) ?? 'sdr');
    else ranges.add((await profileTransfer(bytes, start + 4, end - start - 4)) ?? 'sdr');
  }
  const mastering = properties.some((box) => ['clli', 'mdcv', 'cclv'].includes(box.type));
  if (ranges.size > 1 || (mastering && ranges.has('sdr'))) throw new DamagedPicture();
  const [range] = ranges;
  return range ?? null;
}

/** The property boxes that belong to the primary picture. */
async function primaryProperties(bytes: PictureBytes, meta: readonly Box[]): Promise<Box[]> {
  const primary = named(meta, 'pitm');
  if (!primary) throw new DamagedPicture();
  const wide = (await bytes.read(primary.start, 1)).getUint8(0) > 0;
  const item = await bytes.read(primary.start + 4, wide ? 4 : 2);
  const id = wide ? item.getUint32(0) : item.getUint16(0);
  const properties = await descend(bytes, meta, 'iprp', 'ipco');
  const associations = named(await descend(bytes, meta, 'iprp'), 'ipma');
  if (!associations) throw new DamagedPicture();
  const indexes = await propertyIndexes(bytes, associations, id);
  return indexes.flatMap((index) => properties[index - 1] ?? []);
}

async function propertyIndexes(bytes: PictureBytes, { start }: Box, id: number): Promise<number[]> {
  const header = await bytes.read(start, 8);
  const idSize = header.getUint8(0) > 0 ? 4 : 2;
  const indexSize = header.getUint8(3) & 1 ? 2 : 1;
  let offset = start + 8;
  for (let entry = header.getUint32(4); entry > 0; entry--) {
    const item = await bytes.read(offset, idSize + 1);
    const count = item.getUint8(idSize);
    offset += idSize + 1;
    if ((idSize === 4 ? item.getUint32(0) : item.getUint16(0)) === id) {
      const list = await bytes.read(offset, count * indexSize);
      // The highest bit marks a property as essential.
      return Array.from({ length: count }, (_, index) =>
        indexSize === 2 ? list.getUint16(index * 2) & 0x7fff : list.getUint8(index) & 0x7f
      );
    }
    offset += count * indexSize;
  }
  return [];
}

interface Sequence {
  readonly frames: number;
  readonly range: Range | null;
}

/** The color track of an image sequence. Its alpha is a separate track. */
async function sequence(bytes: PictureBytes, file: readonly Box[]): Promise<Sequence | null> {
  if (!named(file, 'moov')) return null;
  const tracks = (await descend(bytes, file, 'moov')).filter((box) => box.type === 'trak');
  for (const track of tracks) {
    const media = await descend(bytes, [track], 'trak', 'mdia');
    const handler = named(media, 'hdlr');
    if (!handler || text(await bytes.read(handler.start + 8, 4)) !== 'pict') continue;
    const samples = await descend(bytes, media, 'minf', 'stbl');
    const sizes = named(samples, 'stsz');
    const description = named(samples, 'stsd');
    if (!sizes || !description) throw new DamagedPicture();
    const [entry] = await boxes(bytes, description.start + 8, description.end);
    if (!entry) throw new DamagedPicture();
    // The fixed fields of a visual sample entry take 78 bytes.
    const properties = await boxes(bytes, entry.start + 78, entry.end);
    return {
      frames: (await bytes.read(sizes.start + 8, 4)).getUint32(0),
      range: await statedRange(bytes, properties),
    };
  }
  return null;
}

async function hasGainMap(bytes: PictureBytes, meta: readonly Box[]): Promise<boolean> {
  const items = named(meta, 'iinf');
  if (!items) return false;
  const wide = (await bytes.read(items.start, 1)).getUint8(0) > 0;
  for (const { type, start } of await boxes(bytes, items.start + (wide ? 8 : 6), items.end)) {
    if (type !== 'infe') continue;
    const longId = (await bytes.read(start, 1)).getUint8(0) > 2;
    if (text(await bytes.read(start + (longId ? 10 : 8), 4)) === 'tmap') return true;
  }
  return false;
}

async function primaryPixels(
  bytes: PictureBytes,
  properties: readonly Box[]
): Promise<number | null> {
  const extents = named(properties, 'ispe');
  if (!extents || extents.end - extents.start < 12) return null;
  try {
    const size = await bytes.read(extents.start + 4, 8);
    return size.getUint32(0) * size.getUint32(4);
  } catch (cause) {
    if (cause instanceof DamagedPicture) return null;
    throw cause;
  }
}

function avifModel(range: HdrTransfer, frames: number): HdrPictureModel | null {
  if (frames === 1) return `${range}-avif`;
  return range === 'pq' ? 'animated-pq-avif' : null;
}

async function inspectHdrAvif(
  bytes: PictureBytes,
  properties: readonly Box[],
  range: HdrTransfer,
  frames: number,
  temporaryInput: PictureSelectionPolicy['temporaryInput']
): Promise<SourceInspection> {
  const model = avifModel(range, frames);
  if (!model) return unsupportedHdr;
  const admission = checkHdrAdmission(model, bytes.size, temporaryInput);
  if (admission) return admission;
  const pixels = await primaryPixels(bytes, properties);
  if (pixels === null) return refused('Unable to open this picture. Choose it again.');
  return checkHdrExtent(pixels, frames, temporaryInput) ?? { kind: 'hdr' };
}

async function inspectAvif(
  bytes: PictureBytes,
  temporaryInput: PictureSelectionPolicy['temporaryInput']
): Promise<SourceInspection | null> {
  const file = await boxes(bytes, 0, bytes.size);
  const meta = await descend(bytes, file, 'meta');
  if (await hasGainMap(bytes, meta)) return unsupportedHdr;
  const properties = await primaryProperties(bytes, meta);
  const still = await statedRange(bytes, properties);
  const animation = await sequence(bytes, file);
  const range = animation?.range ?? still;
  // Without color boxes only the pixels tell, and those are not read here.
  if (!range || (still && still !== range)) throw new DamagedPicture();
  if (range === 'sdr') return null;
  return inspectHdrAvif(bytes, properties, range, animation?.frames ?? 1, temporaryInput);
}

/** Inspects AVIF and HEIC in one container pass. Returns null for non-HDR or other ISOBMFF files. */
export async function inspectHeif(
  bytes: PictureBytes,
  temporaryInput: PictureSelectionPolicy['temporaryInput']
): Promise<SourceInspection | null> {
  const size = (await bytes.read(0, 4)).getUint32(0);
  const names = text(await bytes.read(8, Math.min(Math.max(size - 8, 4), 512)));
  const brands: string[] = names.match(/.{4}/gs) ?? [];
  if (brands.includes('avif') || brands.includes('avis')) return inspectAvif(bytes, temporaryInput);
  return brands.some((brand) => heicBrands.includes(brand)) ? heicRefusal : null;
}
