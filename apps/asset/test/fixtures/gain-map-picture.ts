import { codes, splitJpegs } from './gain-map.js';
import { gainModel, reconstruct } from './gain-map-model.js';
import {
  compareAppearance,
  cropSquare,
  mapColor,
  type Raster,
  resample,
  turnAndMirror,
} from './hdr-color.js';

const fixture = (name: string) => `./test/fixtures/gain-map/gainmap-${name}.jpg`;

export const gainMapPictures = [
  { name: 'Android ISO', path: fixture('android-iso'), model: 'gain-map-iso-jpeg', gamut: 'p3' },
  {
    name: 'Android Ultra HDR',
    path: fixture('android-xmp'),
    model: 'gain-map-ultra-hdr-jpeg',
    gamut: 'srgb',
  },
  { name: 'newer Apple', path: fixture('apple-new'), model: 'gain-map-apple-jpeg', gamut: 'p3' },
  {
    name: 'older Apple',
    path: fixture('apple-old'),
    model: 'gain-map-apple-maker-note-jpeg',
    gamut: 'p3',
  },
] as const;
export type GainMapPicture = (typeof gainMapPictures)[number];

/** How EXIF orientations display, as anticlockwise turns and a mirror. */
const displays = {
  1: [0, 'none'],
  2: [0, 'left-right'],
  3: [2, 'none'],
  4: [0, 'top-bottom'],
  5: [3, 'left-right'],
  6: [3, 'none'],
  7: [1, 'left-right'],
  8: [1, 'none'],
} as const;
export type Orientation = keyof typeof displays;

/** A copy of the older Apple fixture, the one with an EXIF orientation, that is stored turned. */
export function withOrientation(bytes: Buffer, orientation: Orientation): Buffer {
  const field = Buffer.from('011200030000000100010000', 'hex');
  const at = bytes.indexOf(field);
  if (at < 0) throw new TypeError('No orientation field');
  const copy = Buffer.from(bytes);
  copy.writeUInt16BE(orientation, at + 8);
  return copy;
}

const sdrWhite = 100;
const hdrWhite = 203;

/** Both renditions of a gain-map JPEG as displayed, in cd/m2. */
export async function displayedPicture(bytes: Buffer, orientation: Orientation = 1) {
  const [base = Buffer.alloc(0), map = Buffer.alloc(0)] = splitJpegs(bytes);
  const model = gainModel(base, map);
  const [baseCodes, mapCodes] = await Promise.all([codes(base), codes(map)]);
  const [turns, mirror] = displays[orientation];
  const shown = (range: 'sdr' | 'hdr', white: number) =>
    turnAndMirror(reconstruct(baseCodes, mapCodes, model, range, white), turns, mirror);
  return { sdr: shown('sdr', sdrWhite), hdr: shown('hdr', hdrWhite) };
}

const limits = {
  sdr: {
    deltaEMean: 1,
    deltaEP95: 3,
    deltaEMax: 8,
    luminanceRelativeP95: 0.06,
    luminanceFloorNits: 0.1,
  },
  hdr: {
    deltaEMean: 1.5,
    deltaEP95: 3,
    deltaEMax: 8,
    luminanceRelativeP95: 0.08,
    luminanceFloorNits: 0.1,
  },
} as const;

const toSrgb = (light: number) =>
  light <= 0.0031308 ? 12.92 * light : 1.055 * light ** (1 / 2.4) - 0.055;
const toLinear = (signal: number) =>
  signal <= 0.04045 ? signal / 12.92 : ((signal + 0.055) / 1.055) ** 2.4;

/** The nearest picture an 8-bit base can hold. */
const inEightBits = (raster: Raster) =>
  mapColor(raster, ([r, g, b]) => {
    const nearest = (nits: number) =>
      sdrWhite * toLinear(Math.round(255 * toSrgb(nits / sdrWhite)) / 255);
    return [nearest(r), nearest(g), nearest(b)];
  });

/** What a crop fails, against the same square of the original resampled in linear light. The
 * SDR reference is an authored 8-bit picture, like the ones the limits were measured with. */
export async function comparePicture(
  displayed: { readonly sdr: Raster; readonly hdr: Raster },
  [left, top, size]: readonly [number, number, number],
  output: Buffer,
  gamut: GainMapPicture['gamut']
) {
  const actual = await displayedPicture(output);
  const { width, height } = actual.sdr;
  const reference = (picture: Raster) =>
    resample(cropSquare(picture, left, top, size), width, height);
  return {
    sdr: compareAppearance(inEightBits(reference(displayed.sdr)), actual.sdr, gamut, limits.sdr)
      .failures,
    hdr: compareAppearance(reference(displayed.hdr), actual.hdr, gamut, limits.hdr).failures,
  };
}

/** Puts a base and map with changed sizes back together. The index holds the map's size 70 bytes
 * and its offset 74 bytes into its TIFF header. */
export function joinedPictures(base: Buffer, map: Buffer): Buffer {
  const index = base.indexOf('MPF\0', 0, 'latin1') + 4;
  const updated = Buffer.from(base);
  updated.writeUInt32BE(map.length, index + 70);
  updated.writeUInt32BE(base.length - index, index + 74);
  return Buffer.concat([updated, map]);
}

const profileSegment = (jpeg: Buffer) => {
  const start = jpeg.indexOf('ICC_PROFILE\0', 0, 'latin1') - 4;
  return { start, end: start + 2 + jpeg.readUInt16BE(start + 2) };
};
/** A JPEG whose colour profile is exchanged for that of another. */
export function withProfileOf(jpeg: Buffer, other: Buffer): Buffer {
  const old = profileSegment(jpeg);
  const taken = profileSegment(other);
  return Buffer.concat([
    jpeg.subarray(0, old.start),
    other.subarray(taken.start, taken.end),
    jpeg.subarray(old.end),
  ]);
}

/** Adds a location, a camera and other private notes in the segments phones and editors use. */
export function privateData(bytes: Buffer): { bytes: Buffer; markers: readonly string[] } {
  const markers = ['PRIVATE-GPS-LATITUDE', 'PRIVATE-CAMERA', 'PRIVATE-COMMENT', 'PRIVATE-MAP-NOTE'];
  const segment = (marker: number, body: string) => {
    const header = Buffer.from([0xff, marker, 0, 0]);
    header.writeUInt16BE(body.length + 2, 2);
    return Buffer.concat([header, Buffer.from(body, 'latin1')]);
  };
  const [base = Buffer.alloc(0), map = Buffer.alloc(0)] = splitJpegs(bytes);
  const inserted = (image: Buffer, ...added: Buffer[]) => {
    // Before the tables, so the segments a reader looks for keep their places.
    const at = image.indexOf(Buffer.from([0xff, 0xdb]));
    return Buffer.concat([image.subarray(0, at), ...added, image.subarray(at)]);
  };
  const newBase = inserted(
    base,
    segment(0xe1, `http://ns.adobe.com/xap/1.0/\0<x exif:GPSLatitude="${markers[0]}"/>`),
    segment(0xed, `Photoshop 3.0\0${markers[1]}`),
    segment(0xfe, markers[2] ?? '')
  );
  const newMap = inserted(map, segment(0xfe, markers[3] ?? ''));
  return { bytes: joinedPictures(newBase, newMap), markers };
}
