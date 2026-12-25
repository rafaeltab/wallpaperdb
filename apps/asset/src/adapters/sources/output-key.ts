import { createHash, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { availableParallelism, cpus } from 'node:os';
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

/** How many CPUs this process may run on. An AVIF encoder divides an image by this count and not
 * by Sharp's concurrency. Node's own count is lower under a CPU quota, which the encoder does not
 * see. */
async function allowedCpus() {
  const status = await readFile('/proc/self/status', 'utf8').catch(() => '');
  const mask = /^Cpus_allowed:\s*([\da-f,]+)$/m.exec(status)?.[1];
  if (!mask) return availableParallelism();
  const bits = BigInt(`0x${mask.replaceAll(',', '')}`).toString(2);
  return bits.replaceAll('0', '').length;
}

/** What the CPUs are and which instructions they have. The HDR tools choose their code by it, and
 * their arithmetic rounds differently on a CPU without AVX2. */
async function cpuModels() {
  const facts = /^(?:vendor_id|cpu family|model|flags|CPU implementer|CPU part|Features)\s*:.*$/gm;
  const known = (await readFile('/proc/cpuinfo', 'utf8').catch(() => '')).match(facts);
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

/** Digests files by content, so equal files in different places are equal. */
async function digests(paths: readonly string[]) {
  const read = await Promise.all(
    paths.map((path) =>
      readFile(path).then(
        (bytes) => createHash('sha256').update(bytes).digest('hex'),
        // The kernel provides some libraries without a file.
        () => path
      )
    )
  );
  return [...new Set(read)].sort();
}

/** Keys a job by itself and by the code, libraries, tools and settings that decide what it
 * encodes to. */
export async function outputKeys(options: {
  /** Identifies the code of this build. Without it, no other process shares the keys. */
  readonly renditionCode?: string;
  readonly toolchain?: HdrToolchain;
  readonly hdrThreads: number;
}) {
  const { toolchain } = options;
  const processor = {
    code: options.renditionCode ?? randomUUID(),
    sharp: { ...sharp.versions },
    node: { ...process.versions },
    machine: `${process.platform}-${process.arch}`,
    cpuModels: await cpuModels(),
    // The workers inherit all three, and an encoder may split its work by them.
    cpus: await allowedCpus(),
    threads: sharp.concurrency(),
    simd: sharp.simd(),
    libraries: await digests(loadedLibraries()),
    hdrTools: toolchain
      ? await digests([toolchain.avifdec, toolchain.avifenc, toolchain.ffmpeg])
      : [],
    hdrThreads: options.hdrThreads,
  };
  return (job: PlannedRenditionJob) =>
    repeatableOutputs.has(`${job.path}/${job.format}/${job.motion}`)
      ? createHash('sha256').update(canonicalJson({ processor, job })).digest('hex')
      : undefined;
}
