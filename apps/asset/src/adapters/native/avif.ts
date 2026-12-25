import { createHash } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { pipeline } from 'node:stream/promises';
import { Effect } from 'effect';
import {
  type AvifAnimation,
  type AvifAnimationHeader,
  parseAvifAnimationHeader,
  parseAvifSequenceTiming,
} from './avif-sequence.js';
import type { ActiveNative } from './child.js';
import { type HdrToolchain, NativeToolError, runNativeTool } from './tools.js';

export type HdrGamut = 'p3' | 'rec2020';
export type HdrTransfer = 'pq' | 'hlg';

/** CICP colour primaries of the gamuts the HDR paths carry. */
export const cicpPrimaries = { p3: 12, rec2020: 9 } as const satisfies Record<HdrGamut, number>;
/** CICP transfer characteristics of the HDR transfers. */
export const cicpTransfers = { pq: 16, hlg: 18 } as const satisfies Record<HdrTransfer, number>;

const gamutByPrimaries = new Map<number, HdrGamut>(
  (['p3', 'rec2020'] as const).map((gamut) => [cicpPrimaries[gamut], gamut])
);
const transferByCode = new Map<number, HdrTransfer>(
  (['pq', 'hlg'] as const).map((transfer) => [cicpTransfers[transfer], transfer])
);
export const hdrGamutOf = (primaries: number) => gamutByPrimaries.get(primaries);
export const hdrTransferOf = (transfer: number) => transferByCode.get(transfer);

/** Matrix coefficients the encoder writes back unchanged at 4:4:4. */
const keptMatrices: ReadonlySet<number> = new Set([0, 1, 6, 9]);

/** Bytes of the 16-bit RGBA picture the decoder writes, with room for its container. */
export const decodedPngBytes = (width: number, height: number) => width * height * 8 + 65536;

/** The file path `avifdec --index all` writes for one 0-based frame given its output template. */
export function decodedSequenceFramePath(outputTemplate: string, index: number): string {
  const suffix = `-${String(index).padStart(10, '0')}`;
  const dot = outputTemplate.lastIndexOf('.');
  return dot === -1
    ? `${outputTemplate}${suffix}`
    : `${outputTemplate.slice(0, dot)}${suffix}${outputTemplate.slice(dot)}`;
}

export interface AvifInfo {
  /** Coded size, before the container's rotation and mirroring. */
  readonly width: number;
  readonly height: number;
  /** Size as displayed and as the decoder writes it. */
  readonly orientedWidth: number;
  readonly orientedHeight: number;
  readonly bits: number;
  readonly primaries: number;
  readonly transfer: number;
  readonly matrix: number;
  readonly fullRange: boolean;
  readonly alpha: 'absent' | 'straight' | 'premultiplied';
  /** The Exif orientation equal to the container's rotation and mirroring. */
  readonly orientation: number;
  /** A clean aperture or pixel aspect ratio, which no path applies. */
  readonly aperture: boolean;
  readonly gainMap: boolean;
  readonly icc: boolean;
  readonly exif: boolean;
  readonly xmp: boolean;
  /** `maxCLL,maxPALL` when the container states a content light level. */
  readonly clli: string | undefined;
  readonly frames: number;
  readonly animationHeader?: AvifAnimationHeader | undefined;
  readonly animation?: AvifAnimation | undefined;
  /** The coded pixel format, such as `YUV444`. */
  readonly format: string | undefined;
}

function field(info: string, name: string) {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`^\\s*\\*?\\s*${escaped}\\s*:\\s*(.*)$`, 'm').exec(info)?.[1]?.trim();
}

function alphaOf(value: string | undefined): AvifInfo['alpha'] | undefined {
  if (value === 'Absent') return 'absent';
  if (value === 'Not premultiplied') return 'straight';
  return value === 'Premultiplied' ? 'premultiplied' : undefined;
}

function integers(info: string, names: readonly string[]) {
  const values = names.map((name) => Number.parseInt(field(info, name) ?? '', 10));
  return values.every(Number.isInteger) ? values : undefined;
}

/** Exif orientations by `irot` angle (quarter turns anticlockwise), then by mirror: none,
 * `imir` axis 0 (top-to-bottom) and axis 1 (left-to-right), applied after the rotation. */
const orientations = [
  [1, 4, 2],
  [8, 5, 7],
  [3, 2, 4],
  [6, 7, 5],
] as const;

function orientationOf(info: string) {
  const angle = Number(/^\s*\* irot \(Rotation\)\s*:\s*([0-3])\s*$/m.exec(info)?.[1] ?? 0);
  const axis = /^\s*\* imir \(Mirror\)\s*:\s*([01]) /m.exec(info)?.[1];
  return orientations[angle]?.[axis === undefined ? 0 : Number(axis) + 1] ?? 1;
}

function flags(info: string) {
  const stated = ['Range', 'Transformations', 'Gain map', 'ICC Profile', 'Exif Metadata'].map(
    (name) => field(info, name)
  );
  const xmp = field(info, 'XMP Metadata');
  const [range, transformations, gainMap, icc, exif] = stated;
  if (stated.includes(undefined) || xmp === undefined) return undefined;
  if (range !== 'Full' && range !== 'Limited') return undefined;
  return {
    fullRange: range === 'Full',
    orientation: transformations === 'None' ? 1 : orientationOf(info),
    aperture: /^\s*\* (pasp|clap) \(/m.test(info),
    gainMap: gainMap !== 'Absent',
    icc: icc !== 'Absent',
    exif: exif !== 'Absent',
    xmp: xmp !== 'Absent',
  };
}

/** Coded and displayed size; a quarter turn swaps the displayed axes. */
const sizes = (width: number, height: number, turned: boolean) => ({
  width,
  height,
  orientedWidth: turned ? height : width,
  orientedHeight: turned ? width : height,
});

function parseClli(info: string) {
  const match = /^(\d+),\s*(\d+)$/.exec(field(info, 'CLLI') ?? '');
  return match ? `${match[1]},${match[2]}` : undefined;
}

function parseAnimationFields(info: string, frames: number, width: number, height: number) {
  const animationHeader = parseAvifAnimationHeader(info, frames);
  const animation = parseAvifSequenceTiming(info, frames, width, height);
  return {
    ...(animationHeader ? { animationHeader } : {}),
    ...(animation ? { animation } : {}),
  };
}

/** Reads the container facts `avifdec --info` prints. Anything it does not state is unknown,
 * which no caller treats as a default. */
function parseAvifInfo(info: string): AvifInfo | undefined {
  const resolution = /^(\d+)x(\d+)$/.exec(field(info, 'Resolution') ?? '');
  const codes = integers(info, [
    'Bit Depth',
    'Color Primaries',
    'Transfer Char.',
    'Matrix Coeffs.',
  ]);
  const alpha = alphaOf(field(info, 'Alpha'));
  const stated = flags(info);
  if (!resolution || !codes || !alpha || !stated) return undefined;
  const [bits = 0, primaries = 0, transfer = 0, matrix = 0] = codes;
  const width = Number(resolution[1]);
  const height = Number(resolution[2]);
  const frames = Number(/,\s*(\d+) frames?\s*$/m.exec(info)?.[1] ?? 1);
  return {
    ...sizes(width, height, stated.orientation >= 5),
    bits,
    primaries,
    transfer,
    matrix,
    alpha,
    ...stated,
    clli: parseClli(info),
    frames,
    ...parseAnimationFields(info, frames, width, height),
    format: field(info, 'Format'),
  };
}

export interface HdrAvifEncoding {
  readonly info: AvifInfo;
  readonly transfer: HdrTransfer;
  readonly gamut: HdrGamut;
  readonly bits: 8 | 10 | 12;
}

const hdrBits = (bits: number) => ([8, 10, 12] as const).find((supported) => supported === bits);

/** A layer whose pixels mean what its CICP says: no gain map, ICC profile or aperture. */
const plainLayer = (info: AvifInfo) =>
  !info.gainMap && !info.icc && !info.aperture && decodableMatrix(info);

/** The identity matrix stores RGB planes, which subsampled chroma cannot hold; the decoder
 * fails on such a file only after its container has parsed. */
const decodableMatrix = (info: AvifInfo) => info.matrix !== 0 || info.format === 'YUV444';

function baseHdrAvifEncoding(info: AvifInfo | undefined): HdrAvifEncoding | undefined {
  if (!info || !plainLayer(info) || info.alpha === 'premultiplied') return undefined;
  const transfer = hdrTransferOf(info.transfer);
  const gamut = hdrGamutOf(info.primaries);
  const bits = hdrBits(info.bits);
  if (!transfer || !gamut || !bits) return undefined;
  return keptMatrices.has(info.matrix) ? { info, transfer, gamut, bits } : undefined;
}

/** The encoding of a static PQ or HLG AVIF the HDR paths carry, or nothing for any other
 * AVIF. */
export function hdrAvifEncoding(info: AvifInfo | undefined): HdrAvifEncoding | undefined {
  return info?.frames === 1 ? baseHdrAvifEncoding(info) : undefined;
}

/** Animated HLG stays unsupported. */
export function animatedHdrPqAvifEncoding(info: AvifInfo | undefined): HdrAvifEncoding | undefined {
  if (!info || info.frames < 2 || !info.animationHeader) return undefined;
  const base = baseHdrAvifEncoding(info);
  return base?.transfer === 'pq' ? base : undefined;
}

/** Classifies little-endian 16-bit alpha as the encoder stores it: rounded to the coded depth. */
function codedAlphaCoverage(bits: number) {
  const max = 2 ** bits - 1;
  let opaque = true;
  let binary = true;
  let carry: number | undefined;
  const add = (low: number, high: number) => {
    const coded = Math.round((((high << 8) | low) * max) / 65535);
    if (coded !== max) opaque = false;
    if (coded !== 0 && coded !== max) binary = false;
  };
  return {
    add: (chunk: Buffer) => {
      let offset = 0;
      if (carry !== undefined && chunk.length > 0) {
        add(carry, chunk.readUInt8(0));
        carry = undefined;
        offset = 1;
      }
      for (; offset + 1 < chunk.length; offset += 2)
        add(chunk.readUInt8(offset), chunk.readUInt8(offset + 1));
      if (offset < chunk.length) carry = chunk.readUInt8(offset);
    },
    result: (): 'opaque' | 'binary' | 'fractional' =>
      opaque ? 'opaque' : binary ? 'binary' : 'fractional',
  };
}

const ownExit = (cause: unknown) =>
  cause instanceof NativeToolError && cause.exit.code !== null && !cause.exit.aborted
    ? cause.exit
    : undefined;

/** The exit code of the pinned avifdec when it could not parse or decode the file it read.
 * Every other failure, such as a failed allocation, a full disk or a killed tool, is a host
 * fault and exits differently. */
const avifdecFileAtFault = 3;
const blamesBytes = (cause: unknown) => ownExit(cause)?.code === avifdecFileAtFault;

/** Writes at most `maxBytes` of a stream to a new file and reports what arrived. */
export async function stageBounded(
  input: AsyncIterable<Uint8Array>,
  path: string,
  maxBytes: number,
  signal: AbortSignal
) {
  const hash = createHash('sha256');
  let length = 0;
  const bounded = async function* () {
    for await (const chunk of input) {
      length += chunk.length;
      if (length > maxBytes) return;
      hash.update(chunk);
      yield chunk;
    }
  };
  await pipeline(bounded, createWriteStream(path, { flags: 'wx' }), { signal });
  return { byteLength: length, digest: hash.digest('hex'), exceeded: length > maxBytes };
}

interface AvifToolOptions<E> {
  readonly toolchain: HdrToolchain;
  readonly threads: number;
  /** The largest picture the decoder may allocate. */
  readonly maxPixels: number;
  readonly active?: Set<ActiveNative>;
  /** Maps a tool failure; `rejected` says the failure blames the bytes the tool read. */
  readonly onError: (cause: unknown, rejected: boolean) => E;
}

/** The steps every HDR AVIF path shares. Each tool is a direct child of this process, so
 * interruption kills and reaps whichever one is running. */
export function avifTools<E>(options: AvifToolOptions<E>) {
  const { toolchain } = options;
  const threads = String(options.threads);
  const active = options.active ? { active: options.active } : {};
  const host = (cause: unknown) => options.onError(cause, false);
  return {
    /** Container facts of a file. avifdec decodes what it describes: without these bounds it
     * would decode every frame of a sequence at any size on every core. A file it cannot
     * parse, or one above the pixel limit, fails as rejected. */
    info: (path: string, source: boolean) =>
      runNativeTool({
        path: toolchain.avifdec,
        args: [
          '-j',
          threads,
          '-c',
          'dav1d',
          '--size-limit',
          String(options.maxPixels),
          '--index',
          '0',
          '--info',
          path,
        ],
        maxStdoutBytes: 16384,
        onError: (cause) => options.onError(cause, source && blamesBytes(cause)),
        ...active,
      }).pipe(Effect.map((stdout) => parseAvifInfo(stdout.toString('utf8')))),
    /** Decodes every frame of a sequence with dav1d and parses complete frame timing. Call
     * only after checking frame/pixel limits with `info`. */
    sequenceInfo: (path: string, source: boolean, expectedFrames = 1) =>
      runNativeTool({
        path: toolchain.avifdec,
        args: [
          '-j',
          threads,
          '-c',
          'dav1d',
          '--size-limit',
          String(options.maxPixels),
          '--info',
          path,
        ],
        maxStdoutBytes: Math.max(1024 * 1024, 16384 + 160 * expectedFrames),
        onError: (cause) => options.onError(cause, source && blamesBytes(cause)),
        ...active,
      }).pipe(Effect.map((stdout) => parseAvifInfo(stdout.toString('utf8')))),
    /** Decodes with dav1d to an oriented 16-bit PNG. */
    decode: (source: string, png: string) =>
      runNativeTool({
        path: toolchain.avifdec,
        args: [
          '-j',
          threads,
          '-c',
          'dav1d',
          '-d',
          '16',
          '--png-compress',
          '0',
          '--size-limit',
          String(options.maxPixels),
          source,
          png,
        ],
        maxStdoutBytes: 16384,
        onError: (cause) => options.onError(cause, blamesBytes(cause)),
        ...active,
      }),
    /** Decodes one composed sequence frame with dav1d to an oriented 16-bit PNG. */
    decodeFrame: (source: string, index: number, png: string) =>
      runNativeTool({
        path: toolchain.avifdec,
        args: [
          '-j',
          threads,
          '-c',
          'dav1d',
          '-d',
          '16',
          '--png-compress',
          '0',
          '--size-limit',
          String(options.maxPixels),
          '--index',
          String(index),
          source,
          png,
        ],
        maxStdoutBytes: 16384,
        onError: (cause) => options.onError(cause, blamesBytes(cause)),
        ...active,
      }),
    /** Decodes every composed sequence frame in one pass to oriented 16-bit PNGs named by
     * `decodedSequenceFramePath(pngTemplate, index)`. */
    decodeAllFrames: (source: string, pngTemplate: string) =>
      runNativeTool({
        path: toolchain.avifdec,
        args: [
          '-j',
          threads,
          '-c',
          'dav1d',
          '-d',
          '16',
          '--png-compress',
          '0',
          '--size-limit',
          String(options.maxPixels),
          '--index',
          'all',
          source,
          pngTemplate,
        ],
        onStdout: () => undefined,
        onError: (cause) => options.onError(cause, blamesBytes(cause)),
        ...active,
      }),
    /** Scans the alpha of a 16-bit PNG at the coded depth. */
    alphaCoverage: (png: string, bits: number) => {
      const coverage = codedAlphaCoverage(bits);
      // A separate pass: extracting alpha from a split of another graph crashes FFmpeg 8.1.2.
      return runNativeTool({
        path: toolchain.ffmpeg,
        args: [
          '-v',
          'error',
          '-nostdin',
          '-i',
          png,
          '-vf',
          'format=rgba64le,alphaextract,format=gray16le',
          '-frames:v',
          '1',
          '-threads',
          threads,
          '-f',
          'rawvideo',
          'pipe:1',
        ],
        failOnDiagnostics: true,
        onStdout: coverage.add,
        onError: host,
        ...active,
      }).pipe(Effect.map(() => coverage.result()));
    },
    /** Runs FFmpeg, where any diagnostic at its error level disqualifies the output. */
    ffmpeg: (args: readonly string[]) =>
      runNativeTool({
        path: toolchain.ffmpeg,
        args: ['-v', 'error', '-nostdin', ...args],
        failOnDiagnostics: true,
        onError: host,
        ...active,
      }),
    avifenc: (args: readonly string[]) =>
      runNativeTool({
        path: toolchain.avifenc,
        args: ['-j', threads, ...args],
        onStdout: () => undefined,
        onError: host,
        ...active,
      }),
  };
}
