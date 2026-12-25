import { execFile } from 'node:child_process';
import { copyFile, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import type { Raster } from './hdr-color.js';

const run = promisify(execFile);

/** The bundle `build:hdr-toolchain` exports from the deployment image. */
export const hdrToolchainDir = resolve('.hdr-toolchain');

/** Marks a directory of stand-in tools as the qualified build, with the revision and inputs
 * the real bundle records. */
export async function markQualifiedBuild(dir: string) {
  for (const record of ['revision', 'inputs.sha256'])
    await copyFile(join(hdrToolchainDir, record), join(dir, record));
}
const tool = (name: string) => join(hdrToolchainDir, 'bin', name);

async function inScratch<A>(use: (dir: string) => Promise<A>) {
  const dir = await mkdtemp(join(tmpdir(), 'hdr-fixture-'));
  try {
    return await use(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

export interface AvifEncoding {
  readonly primaries: number;
  readonly transfer: number;
  readonly matrix: number;
  readonly bits: 8 | 10 | 12;
  readonly alpha: boolean;
  readonly fullRange?: boolean;
  /** Embeds camera and location metadata a generated output must not carry. */
  readonly privateMetadata?: boolean;
  readonly icc?: boolean;
  readonly clli?: readonly [maxCll: number, maxPall: number];
  /** Container rotation in anticlockwise quarter turns. */
  readonly irot?: 0 | 1 | 2 | 3;
  /** Container mirror applied after the rotation: 0 top-to-bottom, 1 left-to-right. */
  readonly imir?: 0 | 1;
  /** More than one makes an image sequence that repeats the picture. */
  readonly frames?: number;
  readonly chroma?: '444' | '420';
}

const privateXmp =
  '<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"><rdf:Description xmlns:exif="http://ns.adobe.com/exif/1.0/" xmlns:tiff="http://ns.adobe.com/tiff/1.0/" exif:GPSLatitude="51,0,0N" tiff:Make="HDR-FIXTURE-PRIVATE-CAMERA"/></rdf:RDF></x:xmpmeta>';

/** A little-endian TIFF with one ASCII Make entry. */
function privateExif() {
  const make = Buffer.from('HDR-FIXTURE-PRIVATE-EXIF\0', 'latin1');
  const header = Buffer.alloc(26);
  header.write('II', 0, 'latin1');
  header.writeUInt16LE(42, 2);
  header.writeUInt32LE(8, 4);
  header.writeUInt16LE(1, 8);
  header.writeUInt16LE(0x010f, 10);
  header.writeUInt16LE(2, 12);
  header.writeUInt32LE(make.length, 14);
  header.writeUInt32LE(26, 18);
  return Buffer.concat([header, make]);
}

/** Encodes nonlinear signal samples in [0, 1] as a still AVIF, losslessly when the matrix is
 * the identity. */
export function encodeAvif(signal: Raster, encoding: AvifEncoding): Promise<Buffer> {
  return inScratch(async (dir) => {
    const raw = Buffer.alloc(signal.width * signal.height * (encoding.alpha ? 8 : 6));
    let offset = 0;
    for (let i = 0; i < signal.data.length; i += 4)
      for (let ch = 0; ch < (encoding.alpha ? 4 : 3); ch++) {
        const value = Math.min(1, Math.max(0, signal.data[i + ch] ?? 0));
        offset = raw.writeUInt16LE(Math.round(value * 65535), offset);
      }
    await writeFile(join(dir, 'raw'), raw);
    await run(tool('ffmpeg'), [
      '-v',
      'error',
      '-f',
      'rawvideo',
      '-pix_fmt',
      encoding.alpha ? 'rgba64le' : 'rgb48le',
      '-s',
      `${signal.width}x${signal.height}`,
      '-i',
      join(dir, 'raw'),
      '-frames:v',
      '1',
      join(dir, 'source.png'),
    ]);
    const xmp = join(dir, 'private.xmp');
    const exif = join(dir, 'private.exif');
    const icc = join(dir, 'profile.icc');
    if (encoding.privateMetadata) {
      await writeFile(xmp, privateXmp);
      await writeFile(exif, privateExif());
    }
    if (encoding.icc) await writeFile(icc, Buffer.alloc(256, 'HDR-FIXTURE-ICC '));
    await run(tool('avifenc'), [
      '-c',
      'aom',
      '-j',
      '1',
      '-s',
      '8',
      '-q',
      '100',
      '--qalpha',
      '100',
      '-y',
      encoding.chroma ?? '444',
      '-d',
      String(encoding.bits),
      '--cicp',
      `${encoding.primaries}/${encoding.transfer}/${encoding.matrix}`,
      '-r',
      encoding.fullRange === false ? 'limited' : 'full',
      ...(encoding.privateMetadata ? ['--xmp', xmp, '--exif', exif] : []),
      ...(encoding.icc ? ['--icc', icc] : []),
      ...(encoding.clli ? ['--clli', encoding.clli.join(',')] : []),
      ...(encoding.irot === undefined ? [] : ['--irot', String(encoding.irot)]),
      ...(encoding.imir === undefined ? [] : ['--imir', String(encoding.imir)]),
      ...Array.from({ length: encoding.frames ?? 1 }, () => join(dir, 'source.png')),
      join(dir, 'source.avif'),
    ]);
    return readFile(join(dir, 'source.avif'));
  });
}

export interface AnimatedAvifEncoding extends Omit<AvifEncoding, 'frames'> {
  readonly timescale: number;
  readonly durations: readonly number[];
  readonly repetitionCount: 'infinite' | number;
}

/** Encodes distinct nonlinear signal frames in [0, 1] as an animated AVIF sequence. */
export function encodeAnimatedAvif(
  frames: readonly Raster[],
  encoding: AnimatedAvifEncoding
): Promise<Buffer> {
  return inScratch(async (dir) => {
    const frameArgs: string[] = [];
    for (let index = 0; index < frames.length; index++) {
      const signal = frames[index];
      const duration = encoding.durations[index];
      if (!signal || duration === undefined) throw new Error('Mismatched animation frame');
      const raw = Buffer.alloc(signal.width * signal.height * (encoding.alpha ? 8 : 6));
      let offset = 0;
      for (let i = 0; i < signal.data.length; i += 4)
        for (let ch = 0; ch < (encoding.alpha ? 4 : 3); ch++) {
          const value = Math.min(1, Math.max(0, signal.data[i + ch] ?? 0));
          offset = raw.writeUInt16LE(Math.round(value * 65535), offset);
        }
      const rawPath = join(dir, `raw-${index}`);
      const pngPath = join(dir, `frame-${index}.png`);
      await writeFile(rawPath, raw);
      await run(tool('ffmpeg'), [
        '-v',
        'error',
        '-f',
        'rawvideo',
        '-pix_fmt',
        encoding.alpha ? 'rgba64le' : 'rgb48le',
        '-s',
        `${signal.width}x${signal.height}`,
        '-i',
        rawPath,
        '-frames:v',
        '1',
        pngPath,
      ]);
      frameArgs.push('--duration', String(duration), pngPath);
    }
    const xmp = join(dir, 'private.xmp');
    const exif = join(dir, 'private.exif');
    if (encoding.privateMetadata) {
      await writeFile(xmp, privateXmp);
      await writeFile(exif, privateExif());
    }
    await run(tool('avifenc'), [
      '-c',
      'aom',
      '-j',
      '1',
      '-s',
      '8',
      '-q',
      '100',
      '--qalpha',
      '100',
      '-y',
      encoding.chroma ?? '444',
      '-d',
      String(encoding.bits),
      '--cicp',
      `${encoding.primaries}/${encoding.transfer}/${encoding.matrix}`,
      '-r',
      encoding.fullRange === false ? 'limited' : 'full',
      '--timescale',
      String(encoding.timescale),
      '--repetition-count',
      String(encoding.repetitionCount),
      ...(encoding.privateMetadata ? ['--xmp', xmp, '--exif', exif] : []),
      ...(encoding.clli ? ['--clli', encoding.clli.join(',')] : []),
      ...(encoding.irot === undefined ? [] : ['--irot', String(encoding.irot)]),
      ...(encoding.imir === undefined ? [] : ['--imir', String(encoding.imir)]),
      ...frameArgs,
      join(dir, 'sequence.avif'),
    ]);
    return readFile(join(dir, 'sequence.avif'));
  });
}

export interface DecodedAvif {
  /** What `avifdec --info` prints about the container. */
  readonly info: string;
  /** Nonlinear signal samples in [0, 1], decoded by dav1d. */
  readonly signal: Raster;
}

/** Decodes every frame of an animated AVIF with dav1d, independently of the encoder. */
export function decodeAnimatedAvif(
  bytes: Uint8Array
): Promise<{ readonly info: string; readonly frames: readonly Raster[] }> {
  return inScratch(async (dir) => {
    const path = join(dir, 'sequence.avif');
    await writeFile(path, bytes);
    const { stdout: info } = await run(tool('avifdec'), ['-j', '1', '-c', 'dav1d', '--info', path]);
    const count = Number(/,\s*(\d+) frames?\s*$/m.exec(info)?.[1] ?? 1);
    const rawSize = /Resolution\s*:\s*(\d+)x(\d+)/.exec(info);
    if (!rawSize) throw new Error('Decoder reported no resolution');
    const turned = /^\s*\* irot \(Rotation\)\s*:\s*[13]\s*$/m.test(info);
    const width = Number(turned ? rawSize[2] : rawSize[1]);
    const height = Number(turned ? rawSize[1] : rawSize[2]);
    // One pass: decoding a frame by its index decodes every frame before it again.
    await run(tool('avifdec'), [
      '-j',
      '1',
      '-c',
      'dav1d',
      '-d',
      '16',
      '--png-compress',
      '0',
      '--index',
      'all',
      path,
      join(dir, 'out.png'),
    ]);
    const frameBytes = width * height * 8;
    const frames: Raster[] = [];
    for (let index = 0; index < count; index++) {
      const png = join(dir, `out-${String(index).padStart(10, '0')}.png`);
      const { stdout } = await run(
        tool('ffmpeg'),
        ['-v', 'error', '-i', png, '-f', 'rawvideo', '-pix_fmt', 'rgba64le', 'pipe:1'],
        { encoding: 'buffer', maxBuffer: frameBytes + 1024 }
      );
      if (stdout.length !== frameBytes) throw new Error('Unexpected frame size');
      const data = new Float64Array(width * height * 4);
      for (let i = 0; i < data.length; i++) data[i] = stdout.readUInt16LE(i * 2) / 65535;
      frames.push({ width, height, data });
    }
    return { info, frames };
  });
}

/** Decodes an AVIF with dav1d, independently of the AOM encoder that wrote it. */
export function decodeAvif(bytes: Uint8Array): Promise<DecodedAvif> {
  return inScratch(async (dir) => {
    const path = join(dir, 'image.avif');
    await writeFile(path, bytes);
    const { stdout: info } = await run(tool('avifdec'), ['--info', path]);
    const size = /Resolution\s*:\s*(\d+)x(\d+)/.exec(info);
    if (!size) throw new Error('Decoder reported no resolution');
    const width = Number(size[1]);
    const height = Number(size[2]);
    await run(tool('avifdec'), ['-j', '1', '-c', 'dav1d', '-d', '16', path, join(dir, 'out.png')]);
    const { stdout } = await run(
      tool('ffmpeg'),
      [
        '-v',
        'error',
        '-i',
        join(dir, 'out.png'),
        '-f',
        'rawvideo',
        '-pix_fmt',
        'rgba64le',
        'pipe:1',
      ],
      { encoding: 'buffer', maxBuffer: width * height * 8 + 1024 }
    );
    const data = new Float64Array(width * height * 4);
    for (let i = 0; i < data.length; i++) data[i] = stdout.readUInt16LE(i * 2) / 65535;
    return { info, signal: { width, height, data } };
  });
}
