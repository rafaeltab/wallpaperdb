import { type JpegParts, jpegSegment } from './rgb-jpeg.js';
import { jpegWithProfile } from './still-color-signal.js';

interface ChannelRange {
  /** Gain in stops at the lowest and highest map code. */
  readonly min: number;
  readonly max: number;
}

/** A gain in the base's primaries with gamma 1 and one offset for both renditions. */
export interface GainMapDeclaration {
  readonly channels: readonly [ChannelRange, ChannelRange, ChannelRange];
  readonly offset: number;
  readonly headroomStops: number;
}

const denominator = 2 ** 20;
const minSigned = -(2 ** 31);
const maxSigned = 2 ** 31 - 1;
const maxUnsigned = 2 ** 32 - 1;
const numerator = (value: number) => Math.round(value * denominator);
const positiveNumerator = (value: number) => Math.max(1, numerator(value));
const fitsSigned = (value: number) => {
  const scaled = numerator(value);
  return Number.isFinite(value) && scaled >= minSigned && scaled <= maxSigned;
};
const fitsPositiveUnsigned = (value: number) =>
  Number.isFinite(value) && value > 0 && numerator(value) <= maxUnsigned;

/** Whether every rational field fits ISO 21496-1's 32-bit signed and unsigned encoding. */
export function canWriteGainMap({ channels, offset, headroomStops }: GainMapDeclaration): boolean {
  return (
    fitsPositiveUnsigned(headroomStops) &&
    fitsSigned(offset) &&
    channels.every(({ min, max }) => fitsSigned(min) && fitsSigned(max) && max >= min)
  );
}

const isoUrn = Buffer.from('urn:iso:std:iso:ts:21496:-1\0', 'latin1');
/** Minimum and writer version 0. */
const isoVersion = Buffer.alloc(4);

function isoMetadata({ channels, offset, headroomStops }: GainMapDeclaration) {
  const fields: readonly { readonly value: number; readonly unsigned: boolean }[] = [
    { value: 0, unsigned: true },
    { value: positiveNumerator(headroomStops), unsigned: true },
    ...channels.flatMap(({ min, max }) => [
      { value: numerator(min), unsigned: false },
      { value: numerator(max), unsigned: false },
      { value: denominator, unsigned: true },
      { value: numerator(offset), unsigned: false },
      { value: numerator(offset), unsigned: false },
    ]),
  ];
  const data = Buffer.alloc(1 + fields.length * 8);
  // Three channels, applied in the base's primaries.
  data.writeUInt8(0xc0, 0);
  for (const [index, field] of fields.entries()) {
    if (field.unsigned) data.writeUInt32BE(field.value, 1 + index * 8);
    else data.writeInt32BE(field.value, 1 + index * 8);
    data.writeUInt32BE(denominator, 5 + index * 8);
  }
  return jpegSegment(0xe2, isoUrn, isoVersion, data);
}

const xmpSegment = (namespaces: string, properties: string, body: string) =>
  jpegSegment(
    0xe1,
    Buffer.from(
      'http://ns.adobe.com/xap/1.0/\0<x:xmpmeta xmlns:x="adobe:ns:meta/">' +
        '<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">' +
        `<rdf:Description rdf:about="" xmlns:hdrgm="http://ns.adobe.com/hdr-gain-map/1.0/"${namespaces}` +
        ` hdrgm:Version="1.0"${properties}>${body}</rdf:Description></rdf:RDF></x:xmpmeta>`,
      'latin1'
    )
  );

/** The gain as Ultra HDR version 1 states it, with the same rounded values as the ISO metadata. */
function ultraHdrMetadata({ channels, offset, headroomStops }: GainMapDeclaration) {
  const number = (value: number) => String(numerator(value) / denominator);
  const list = (name: string, values: readonly number[]) =>
    `<hdrgm:${name}><rdf:Seq>${values.map((value) => `<rdf:li>${number(value)}</rdf:li>`).join('')}</rdf:Seq></hdrgm:${name}>`;
  const headroom = String(positiveNumerator(headroomStops) / denominator);
  return xmpSegment(
    '',
    ` hdrgm:Gamma="1" hdrgm:OffsetSDR="${number(offset)}" hdrgm:OffsetHDR="${number(offset)}"` +
      ` hdrgm:HDRCapacityMin="0" hdrgm:HDRCapacityMax="${headroom}" hdrgm:BaseRenditionIsHDR="False"`,
    list(
      'GainMapMin',
      channels.map(({ min }) => min)
    ) +
      list(
        'GainMapMax',
        channels.map(({ max }) => max)
      )
  );
}

/** Lists the two images for an Ultra HDR reader. */
const containerDirectory = (mapBytes: number) =>
  xmpSegment(
    ' xmlns:Container="http://ns.google.com/photos/1.0/container/" xmlns:Item="http://ns.google.com/photos/1.0/container/item/"',
    '',
    '<Container:Directory><rdf:Seq>' +
      '<rdf:li rdf:parseType="Resource"><Container:Item Item:Semantic="Primary" Item:Mime="image/jpeg"/></rdf:li>' +
      `<rdf:li rdf:parseType="Resource"><Container:Item Item:Semantic="GainMap" Item:Mime="image/jpeg" Item:Length="${mapBytes}"/></rdf:li>` +
      '</rdf:Seq></Container:Directory>'
  );

const mpfHeader = Buffer.from('MPF\0', 'latin1');
const mpfTiffBytes = 82;
const mpfSegmentBytes = 4 + mpfHeader.length + mpfTiffBytes;

/** The Multi-Picture Format index of CIPA DC-007 for a base and one more image after it. */
function multiPictureIndex(primaryBytes: number, mapBytes: number, tiffStart: number) {
  const tiff = Buffer.alloc(mpfTiffBytes);
  tiff.write('MM', 'latin1');
  tiff.writeUInt16BE(42, 2);
  tiff.writeUInt32BE(8, 4);
  tiff.writeUInt16BE(3, 8);
  const field = (index: number, tag: number, type: number, count: number, value: number) => {
    const at = 10 + index * 12;
    tiff.writeUInt16BE(tag, at);
    tiff.writeUInt16BE(type, at + 2);
    tiff.writeUInt32BE(count, at + 4);
    tiff.writeUInt32BE(value, at + 8);
  };
  field(0, 0xb000, 7, 4, Buffer.from('0100', 'latin1').readUInt32BE());
  field(1, 0xb001, 4, 1, 2);
  field(2, 0xb002, 7, 32, 50);
  // The baseline primary image, whose offset is zero by definition, then the map.
  tiff.writeUInt32BE(0x00030000, 50);
  tiff.writeUInt32BE(primaryBytes, 54);
  tiff.writeUInt32BE(mapBytes, 70);
  tiff.writeUInt32BE(primaryBytes - tiffStart, 74);
  return jpegSegment(0xe2, mpfHeader, tiff);
}

/** Joins a base and its map into one gain-map JPEG. ISO 21496-1 and Ultra HDR readers find the
 * same gain in it, and every other reader shows the base. */
export function writeGainMapJpeg(
  base: JpegParts,
  map: JpegParts,
  declaration: GainMapDeclaration,
  baseProfile?: Buffer
): Buffer {
  if (!canWriteGainMap(declaration)) throw new RangeError('Gain map declaration is out of range');
  const mapImage = Buffer.concat([
    map.head,
    ultraHdrMetadata(declaration),
    isoMetadata(declaration),
    map.image,
  ]);
  const head = Buffer.concat([
    baseProfile ? jpegWithProfile(base.head, baseProfile) : base.head,
    containerDirectory(mapImage.length),
    jpegSegment(0xe2, isoUrn, isoVersion),
  ]);
  const primaryBytes = head.length + mpfSegmentBytes + base.image.length;
  const tiffStart = head.length + 4 + mpfHeader.length;
  return Buffer.concat([
    head,
    multiPictureIndex(primaryBytes, mapImage.length, tiffStart),
    base.image,
    mapImage,
  ]);
}
