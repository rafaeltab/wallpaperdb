/** Test-side gain-map JPEG base reader, independent of the production container code. */
import sharp from 'sharp';
import { apply, inverse, type Matrix, type Raster, type Triple, toXyz } from './hdr-color.js';

/** Splits concatenated JPEG images by walking markers, so it needs no MPF directory. */
export function splitJpegs(bytes: Buffer): Buffer[] {
  const images: Buffer[] = [];
  let at = 0;
  while (at + 1 < bytes.length && bytes[at] === 0xff && bytes[at + 1] === 0xd8) {
    const end = endOfImage(bytes, at);
    images.push(bytes.subarray(at, end));
    at = end;
    while (at < bytes.length && !(bytes[at] === 0xff && bytes[at + 1] === 0xd8)) at++;
  }
  return images;
}

function endOfImage(bytes: Buffer, start: number): number {
  let at = start + 2;
  for (;;) {
    if (bytes[at] !== 0xff) throw new TypeError(`No marker at ${at}`);
    const marker = bytes[at + 1] ?? 0;
    if (marker === 0xd9) return at + 2;
    const length = bytes.readUInt16BE(at + 2);
    at += 2 + length;
    if (marker !== 0xda) continue;
    // Entropy-coded data: stop at the next marker that is not stuffing or a restart.
    for (;;) {
      if (at + 1 >= bytes.length) throw new TypeError('Truncated scan');
      const next = bytes[at + 1] ?? 0;
      if (bytes[at] === 0xff && next !== 0 && !(next >= 0xd0 && next <= 0xd7) && next !== 0xff)
        break;
      at++;
    }
  }
}

interface Codes {
  readonly width: number;
  readonly height: number;
  readonly channels: number;
  /** Stored 8-bit codes, with no colour management applied. */
  readonly data: Buffer;
}

export async function codes(jpeg: Buffer): Promise<Codes> {
  const { data, info } = await sharp(jpeg)
    .keepIccProfile()
    .raw()
    .toBuffer({ resolveWithObject: true });
  return { width: info.width, height: info.height, channels: info.channels, data };
}

const srgbToLinear = (code: number) => {
  const v = code / 255;
  return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
};

// IEC 61966-2-1 sRGB primaries with a D65 white.
const srgbToXyz: Matrix = [
  [0.4123907992659595, 0.357584339383878, 0.1804807884018343],
  [0.2126390058715104, 0.715168678767756, 0.0721923153607337],
  [0.0193308187155918, 0.119194779794626, 0.9505321522496608],
];
const xyzToSrgb = inverse(srgbToXyz);
const srgbEncode = (linear: number) =>
  linear <= 0.0031308 ? 12.92 * linear : 1.055 * linear ** (1 / 2.4) - 0.055;

/** The authored base as an sRGB signal in [0, 1]. Display P3 samples, which use the sRGB
 * transfer, are converted colorimetrically; colors outside sRGB clip. */
export function baseSrgbSignal(base: Codes, gamut: 'srgb' | 'p3'): Raster {
  const data = new Float64Array(base.width * base.height * 4);
  for (let i = 0; i < base.width * base.height; i++) {
    const code = (ch: number) => base.data[i * base.channels + ch] ?? 0;
    const stored: Triple = [code(0), code(1), code(2)];
    const signal =
      gamut === 'srgb'
        ? stored.map((value) => value / 255)
        : apply(
            xyzToSrgb,
            apply(toXyz.p3, [
              srgbToLinear(stored[0]),
              srgbToLinear(stored[1]),
              srgbToLinear(stored[2]),
            ])
          ).map((value) => srgbEncode(Math.min(1, Math.max(0, value))));
    data.set([signal[0] ?? 0, signal[1] ?? 0, signal[2] ?? 0, 1], i * 4);
  }
  return { width: base.width, height: base.height, data };
}
