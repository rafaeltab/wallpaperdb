import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { availableParallelism, cpus } from 'node:os';
import { Effect } from 'effect';
import sharp from 'sharp';
import { canonicalJson, type PlannedRenditionJob } from '../../capabilities/sources/index.js';
import type { HdrToolchain } from '../native/index.js';

type OutputKind =
  `${PlannedRenditionJob['path']}/${PlannedRenditionJob['format']}/${PlannedRenditionJob['motion']}`;

/** Outputs that repeat byte for byte when an equal job runs again, as
 * test/repeatable-output.test.ts checks for each. Other outputs get no key: an animated AVIF, for
 * one, records when it was written. */
const repeatableOutputs: ReadonlySet<OutputKind> = new Set([
  'sdr-resize/jpg/static',
  'sdr-resize/png/static',
  'sdr-resize/webp/static',
  'sdr-resize/webp/animated',
  'convert/jpg/static',
  'convert/png/static',
  'convert/webp/static',
  'convert/webp/animated',
  'convert/avif/static',
  'convert/gif/static',
  'convert/gif/animated',
  'embedded-sdr-base/webp/static',
  'hdr-resize/avif/static',
  'hdr-to-sdr/avif/static',
  'hdr-to-sdr/webp/static',
  'hdr-to-sdr/webp/animated',
  'hdr-to-sdr/jpg/static',
  'hdr-to-sdr/png/static',
]);

const missing = (cause: unknown) =>
  cause instanceof Error && 'code' in cause && cause.code === 'ENOENT';

/** How many CPUs this process may run on, or undefined when that can't be read. An AVIF encoder
 * divides an image by this count and not by Sharp's concurrency. Node's own count is lower under a
 * CPU quota, which the encoder does not see. */
function allowedCpus() {
  try {
    const mask = /^Cpus_allowed:\s*([\da-f,]+)$/m.exec(
      readFileSync('/proc/self/status', 'utf8')
    )?.[1];
    if (!mask) return undefined;
    const bits = BigInt(`0x${mask.replaceAll(',', '')}`).toString(2);
    return bits.replaceAll('0', '').length;
  } catch (cause) {
    return missing(cause) ? availableParallelism() : undefined;
  }
}

/** What the CPUs are and which instructions they have. The HDR tools choose their code by it, and
 * their arithmetic rounds differently on a CPU without AVX2. */
async function cpuModels() {
  const facts = /^(?:vendor_id|cpu family|model|flags|CPU implementer|CPU part|Features)\s*:.*$/gm;
  const cpuinfo = await readFile('/proc/cpuinfo', 'utf8').catch((cause) => {
    if (missing(cause)) return '';
    throw cause;
  });
  const known = cpuinfo.match(facts);
  return [...new Set(known ?? cpus().map(({ model }) => model))].sort();
}

/** The native libraries this process has loaded, which its workers load too. */
function loadedLibraries(): readonly string[] {
  const { report } = process;
  const excludeNetwork: unknown = Reflect.get(report, 'excludeNetwork');
  // Otherwise the report looks up the host of every open connection.
  Reflect.set(report, 'excludeNetwork', true);
  const libraries: unknown = Reflect.get(report.getReport(), 'sharedObjects');
  Reflect.set(report, 'excludeNetwork', excludeNetwork);
  return Array.isArray(libraries) ? libraries.filter((path) => typeof path === 'string') : [];
}

async function digests(paths: readonly string[]) {
  const read = await Promise.all(
    paths.map(async (path) =>
      // The kernel provides some libraries without a file, under a bare name.
      path.includes('/')
        ? createHash('sha256')
            .update(await readFile(path))
            .digest('hex')
        : path
    )
  );
  return [...new Set(read)].sort();
}

/** What decides the output of this process and its workers for as long as it runs. */
const processorFacts = async (toolchain: HdrToolchain | undefined, hdrThreads: number) => ({
  sharp: { ...sharp.versions },
  node: { ...process.versions },
  machine: `${process.platform}-${process.arch}`,
  cpuModels: await cpuModels(),
  threads: sharp.concurrency(),
  simd: sharp.simd(),
  libraries: await digests(loadedLibraries()),
  hdrTools: toolchain
    ? await digests([toolchain.avifdec, toolchain.avifenc, toolchain.ffmpeg])
    : [],
  hdrThreads,
});

/** Keys a job by itself and by all that decides what it encodes to. Processes share keys only when
 * the build and everything else is known. */
export const outputKeys = Effect.fnUntraced(function* (options: {
  readonly renditionCode?: string;
  readonly toolchain?: HdrToolchain;
  readonly hdrThreads: number;
}) {
  const { renditionCode } = options;
  const unshared = { process: randomUUID() };
  const processor =
    renditionCode === undefined
      ? unshared
      : yield* Effect.tryPromise(() => processorFacts(options.toolchain, options.hdrThreads)).pipe(
          Effect.map((facts) => ({ renditionCode, ...facts })),
          Effect.catch((cause) =>
            Effect.logWarning(
              'Rendition output keys are not shared: what decides the output could not be read',
              { cause }
            ).pipe(Effect.as(unshared))
          )
        );
  return (job: PlannedRenditionJob) => {
    if (!repeatableOutputs.has(`${job.path}/${job.format}/${job.motion}`)) return undefined;
    // An operator can change this while the process runs, and each new worker takes it over.
    const cpus = allowedCpus();
    return cpus === undefined
      ? undefined
      : createHash('sha256').update(canonicalJson({ processor, cpus, job })).digest('hex');
  };
});
