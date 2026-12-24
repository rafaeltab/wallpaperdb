import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import type { Raster } from './hdr-color.js';

const run = promisify(execFile);

/** The bundle `build:hdr-toolchain` exports from the deployment image. */
export const hdrToolchainDir = resolve('.hdr-toolchain');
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
}

const privateXmp =
  '<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"><rdf:Description xmlns:exif="http://ns.adobe.com/exif/1.0/" xmlns:tiff="http://ns.adobe.com/tiff/1.0/" exif:GPSLatitude="51,0,0N" tiff:Make="HDR-FIXTURE-PRIVATE-CAMERA"/></rdf:RDF></x:xmpmeta>';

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
    if (encoding.privateMetadata) await writeFile(xmp, privateXmp);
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
      '444',
      '-d',
      String(encoding.bits),
      '--cicp',
      `${encoding.primaries}/${encoding.transfer}/${encoding.matrix}`,
      '-r',
      encoding.fullRange === false ? 'limited' : 'full',
      ...(encoding.privateMetadata ? ['--xmp', xmp] : []),
      join(dir, 'source.png'),
      join(dir, 'source.avif'),
    ]);
    return readFile(join(dir, 'source.avif'));
  });
}

export interface DecodedAvif {
  /** What `avifdec --info` prints about the container. */
  readonly info: string;
  /** Nonlinear signal samples in [0, 1], decoded by dav1d. */
  readonly signal: Raster;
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
