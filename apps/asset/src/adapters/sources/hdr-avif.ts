import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { Effect } from 'effect';
import { type RenditionProcessingJob, SourceFailure } from '../../capabilities/sources/index.js';
import {
  type ActiveNative,
  type HdrToolchain,
  NativeToolError,
  runNativeTool,
} from '../native/index.js';
import {
  cicpPrimaries,
  cicpTransfers,
  type HdrGamut,
  type HdrTransfer,
  hdrResizeFilterGraph,
} from './hdr-avif-filters.js';

class HdrAvifError extends Error {
  readonly _tag = 'HdrAvifError';
}

/** Settings of the same-transfer HDR AVIF path. Any change needs new qualification evidence
 * and a new revision. */
const hdrAvifProfile = {
  revision: 'hdr-avif-1',
  encoder: 'aom',
  speed: 6,
  quality: 100,
  alphaQuality: 100,
  chroma: '444',
} as const;

/** Matrix coefficients the encoder writes back unchanged at 4:4:4. */
const keptMatrices: ReadonlySet<number> = new Set([0, 1, 6, 9]);

interface AvifInfo {
  readonly width: number;
  readonly height: number;
  readonly bits: number;
  readonly primaries: number;
  readonly transfer: number;
  readonly matrix: number;
  readonly fullRange: boolean;
  readonly alpha: 'absent' | 'straight' | 'premultiplied';
  readonly transformed: boolean;
  readonly gainMap: boolean;
  readonly icc: boolean;
  /** `maxCLL,maxPALL` when the container states a content light level. */
  readonly clli: string | undefined;
  readonly frames: number;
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

function integers<const Names extends readonly string[]>(info: string, names: Names) {
  const values = names.map((name) => Number.parseInt(field(info, name) ?? '', 10));
  return values.every(Number.isInteger) ? values : undefined;
}

function flags(info: string) {
  const range = field(info, 'Range');
  const transformations = field(info, 'Transformations');
  const gainMap = field(info, 'Gain map');
  const icc = field(info, 'ICC Profile');
  if (range !== 'Full' && range !== 'Limited') return undefined;
  if (transformations === undefined || gainMap === undefined || icc === undefined) return undefined;
  return {
    icc: icc !== 'Absent',
    fullRange: range === 'Full',
    transformed: transformations !== 'None',
    gainMap: gainMap !== 'Absent',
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
  const frames = /,\s*(\d+) frames?\s*$/m.exec(info)?.[1];
  return {
    width: Number(resolution[1]),
    height: Number(resolution[2]),
    bits,
    primaries,
    transfer,
    matrix,
    alpha,
    ...stated,
    clli: /^(\d+),\s*(\d+)$/
      .exec(field(info, 'CLLI') ?? '')
      ?.slice(1)
      .join(','),
    frames: frames ? Number(frames) : 1,
  };
}

const gamutByPrimaries = new Map<number, HdrGamut>(
  (['p3', 'rec2020'] as const).map((gamut) => [cicpPrimaries[gamut], gamut])
);
const transferByCode = new Map<number, HdrTransfer>(
  (['pq', 'hlg'] as const).map((transfer) => [cicpTransfers[transfer], transfer])
);

interface HdrAvifRun {
  readonly job: RenditionProcessingJob;
  readonly bits: 8 | 10 | 12;
  readonly dir: string;
  readonly input: AsyncIterable<Uint8Array>;
  readonly maxOutputBytes: number;
  readonly toolchain: HdrToolchain;
  readonly threads: number;
  readonly active: Set<ActiveNative>;
}

const persistent = (cause: unknown) =>
  new SourceFailure({ operation: 'resize-rendition', cause, persistent: true });

const failed = (cause: unknown) => new SourceFailure({ operation: 'resize-rendition', cause });

const ownExit = (cause: unknown) =>
  cause instanceof NativeToolError && cause.exit.code !== null && !cause.exit.aborted
    ? cause.exit
    : undefined;

/** Reading container facts writes nothing, so a tool that exits on its own there rejects the
 * Source bytes, and does so again on every retry. A killed tool does not. */
const unreadable = (cause: unknown) => (ownExit(cause) ? persistent(cause) : failed(cause));

/** The decode also writes an intermediate, so only its stated decode error blames the Source;
 * a full disk or failed allocation is a host fault. */
function undecodable(cause: unknown) {
  const diagnostics = ownExit(cause)?.diagnostics ?? '';
  const rejected = diagnostics.includes('Failed to decode') && !diagnostics.includes('memory');
  return rejected ? persistent(cause) : failed(cause);
}

async function stageSource(run: HdrAvifRun, path: string, signal: AbortSignal) {
  const { byteLength, digest } = run.job.sourceFacts;
  const hash = createHash('sha256');
  let length = 0;
  const bounded = async function* () {
    for await (const chunk of run.input) {
      length += chunk.length;
      if (length > byteLength) return;
      hash.update(chunk);
      yield chunk;
    }
  };
  await pipeline(bounded, createWriteStream(path, { flags: 'wx' }), { signal });
  return length === byteLength && hash.digest('hex') === digest;
}

async function digestFile(path: string, signal: AbortSignal) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path, { signal })) hash.update(chunk);
  return hash.digest('hex');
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

interface SourceEncoding {
  readonly info: AvifInfo;
  readonly transfer: HdrTransfer;
  readonly gamut: HdrGamut;
}

/** One untransformed layer of the dimensions the Source facts state. */
const singleLayer = (info: AvifInfo, job: RenditionProcessingJob) =>
  info.frames === 1 &&
  !info.gainMap &&
  !info.transformed &&
  !info.icc &&
  info.width === job.sourceFacts.width &&
  info.height === job.sourceFacts.height;

/** The Source must be the static single-layer HDR AVIF its facts and the job describe. */
function sourceEncoding(run: HdrAvifRun, info: AvifInfo | undefined): SourceEncoding | undefined {
  if (!info || !singleLayer(info, run.job)) return undefined;
  const transfer = transferByCode.get(info.transfer);
  const gamut = gamutByPrimaries.get(info.primaries);
  if (!transfer || gamut !== run.job.gamut || info.bits !== run.bits) return undefined;
  if (!keptMatrices.has(info.matrix) || info.alpha === 'premultiplied') return undefined;
  return { info, transfer, gamut };
}

/** Facts of the generated bytes, read back from the encoded file instead of assumed. */
function outputFacts(
  encoded: AvifInfo,
  byteLength: number,
  digest: string,
  coverage: 'opaque' | 'binary' | 'fractional'
) {
  return {
    width: encoded.width,
    height: encoded.height,
    format: 'avif' as const,
    mimeType: 'image/avif' as const,
    byteLength,
    digest,
    motion: 'static' as const,
    range: transferByCode.has(encoded.transfer) ? ('hdr' as const) : null,
    gamut: gamutByPrimaries.get(encoded.primaries) ?? null,
    depth: { kind: 'single' as const, bits: encoded.bits },
    alpha: encoded.alpha === 'absent' ? ('opaque' as const) : coverage,
    orientation: encoded.transformed ? 0 : 1,
  };
}

const resampledFraming = (framing: RenditionProcessingJob['framing']) =>
  framing === 'cover' || framing === 'fill' ? framing : 'proportional';

/** Resizes one static PQ or HLG AVIF into an AVIF with the same transfer, primaries, matrix,
 * range, coded depth and alpha. Every tool is a direct child of this process, so interruption
 * kills and reaps whichever one is running. Generated bytes carry no Source metadata: only
 * decoded pixels cross from the Source to the encoder. */
export function processHdrAvif(run: HdrAvifRun) {
  const { job, toolchain } = run;
  const paths = {
    source: join(run.dir, 'input.avif'),
    decoded: join(run.dir, 'decoded.png'),
    resized: join(run.dir, 'resized.png'),
    output: join(run.dir, 'output'),
  };
  const threads = String(run.threads);
  const tool = (path: string, args: readonly string[], onError = failed) =>
    runNativeTool({ path, args, maxStdoutBytes: 16384, onError, active: run.active });
  const inspect = (path: string, onError = failed) =>
    tool(toolchain.avifdec, ['--info', path], onError).pipe(
      Effect.map((stdout) => parseAvifInfo(stdout.toString('utf8')))
    );
  return Effect.gen(function* () {
    const intact = yield* Effect.tryPromise({
      try: (signal) => stageSource(run, paths.source, signal),
      catch: (cause) => new SourceFailure({ operation: 'stage-rendition', cause }),
    });
    if (!intact) return yield* persistent(new HdrAvifError('Source bytes differ from their facts'));
    const source = sourceEncoding(run, yield* inspect(paths.source, unreadable));
    if (!source) return yield* persistent(new HdrAvifError('Source is not the qualified model'));
    const alpha = source.info.alpha !== 'absent';
    yield* tool(
      toolchain.avifdec,
      [
        '-j',
        threads,
        '-c',
        'dav1d',
        '-d',
        '16',
        '--png-compress',
        '0',
        paths.source,
        paths.decoded,
      ],
      undecodable
    );
    const coverage = codedAlphaCoverage(run.bits);
    yield* runNativeTool({
      path: toolchain.ffmpeg,
      args: [
        '-v',
        'error',
        '-nostdin',
        '-filter_complex_threads',
        threads,
        '-i',
        paths.decoded,
        '-filter_complex',
        hdrResizeFilterGraph({
          transfer: source.transfer,
          gamut: source.gamut,
          alpha,
          sourceWidth: source.info.width,
          sourceHeight: source.info.height,
          width: job.width,
          height: job.height,
          framing: resampledFraming(job.framing),
        }),
        '-map',
        '[out]',
        '-frames:v',
        '1',
        '-map_metadata',
        '-1',
        '-compression_level',
        '0',
        '-threads',
        threads,
        '-f',
        'image2',
        '-update',
        '1',
        paths.resized,
      ],
      failOnDiagnostics: true,
      onError: failed,
      active: run.active,
    });
    // A separate pass: extracting alpha from a split of the resize graph crashes FFmpeg 8.1.2.
    if (alpha)
      yield* runNativeTool({
        path: toolchain.ffmpeg,
        args: [
          '-v',
          'error',
          '-nostdin',
          '-i',
          paths.resized,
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
        onError: failed,
        active: run.active,
      });
    yield* tool(toolchain.avifenc, [
      '-c',
      hdrAvifProfile.encoder,
      '-j',
      threads,
      '-s',
      String(hdrAvifProfile.speed),
      '-q',
      String(hdrAvifProfile.quality),
      '--qalpha',
      String(hdrAvifProfile.alphaQuality),
      '-y',
      hdrAvifProfile.chroma,
      '-d',
      String(run.bits),
      '--cicp',
      `${source.info.primaries}/${source.info.transfer}/${source.info.matrix}`,
      '-r',
      source.info.fullRange ? 'full' : 'limited',
      ...(source.info.clli ? ['--clli', source.info.clli] : []),
      '--ignore-exif',
      '--ignore-xmp',
      '--ignore-profile',
      paths.resized,
      paths.output,
    ]);
    const encoded = yield* inspect(paths.output);
    const size = yield* Effect.tryPromise({
      try: () => stat(paths.output),
      catch: (cause) => new SourceFailure({ operation: 'stage-rendition', cause }),
    });
    if (size.size > run.maxOutputBytes) return { limitExceeded: true as const };
    if (!encoded) return yield* persistent(new HdrAvifError('Output facts are unreadable'));
    const digest = yield* Effect.tryPromise({
      try: (signal) => digestFile(paths.output, signal),
      catch: (cause) => new SourceFailure({ operation: 'stage-rendition', cause }),
    });
    return { facts: outputFacts(encoded, size.size, digest, coverage.result()) };
  });
}
