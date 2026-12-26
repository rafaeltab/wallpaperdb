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

/** What each online CPU of the machine is, by number. The HDR tools choose their code by its
 * instructions, and their arithmetic rounds differently on a CPU without AVX2. */
async function onlineCpus(): Promise<ReadonlyMap<number, string>> {
  const facts = /^(?:vendor_id|cpu family|model|flags|CPU implementer|CPU part|Features)\s*:.*$/gm;
  const cpuinfo = await readFile('/proc/cpuinfo', 'utf8').catch((cause) => {
    if (missing(cause)) return undefined;
    throw cause;
  });
  if (cpuinfo === undefined) return new Map(cpus().map(({ model }, number) => [number, model]));
  return new Map(
    cpuinfo.split(/\n\s*\n/).flatMap((cpu) => {
      const number = /^processor\s*:\s*(\d+)$/m.exec(cpu)?.[1];
      return number ? [[Number(number), (cpu.match(facts) ?? []).join('\n')] as const] : [];
    })
  );
}

/** The CPUs this process may run on, or undefined when that can't be read or they differ. An AVIF
 * encoder divides an image by their count and not by Sharp's concurrency. Node's own count is
 * lower under a CPU quota, which the encoder does not see. */
function allowedCpus(online: ReadonlyMap<number, string>) {
  let status: string;
  try {
    status = readFileSync('/proc/self/status', 'utf8');
  } catch (cause) {
    if (!missing(cause)) return undefined;
    return { count: availableParallelism(), facts: [...new Set(online.values())] };
  }
  const digits = /^Cpus_allowed:\s*([\da-f,]+)$/m.exec(status)?.[1];
  if (!digits) return undefined;
  const mask = BigInt(`0x${digits.replaceAll(',', '')}`);
  // The mask may also name CPUs that are not online.
  const allowed = [...online].filter(([number]) => (mask >> BigInt(number)) & 1n);
  const facts = [...new Set(allowed.map(([, fact]) => fact))];
  return facts.length === 1 ? { count: allowed.length, facts } : undefined;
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
  threads: sharp.concurrency(),
  simd: sharp.simd(),
  libraries: await digests(loadedLibraries()),
  hdrTools: toolchain
    ? await digests([toolchain.avifdec, toolchain.avifenc, toolchain.ffmpeg])
    : [],
  hdrThreads,
});

/** Keys a job by itself and by all that decides what it encodes to. Without a rendition code no
 * other process shares the keys, and there are none when what decides the output is unknown. */
export const outputKeys = Effect.fnUntraced(function* (options: {
  readonly renditionCode?: string;
  readonly toolchain?: HdrToolchain;
  readonly hdrThreads: number;
}) {
  const renditionCode = options.renditionCode ?? randomUUID();
  const known = yield* Effect.tryPromise(async () => ({
    processor: await processorFacts(options.toolchain, options.hdrThreads),
    online: await onlineCpus(),
  })).pipe(
    Effect.catch((cause) =>
      Effect.logWarning(
        'Every rendition recheck encodes again: what decides the output could not be read',
        { cause }
      ).pipe(Effect.as(undefined))
    )
  );
  return (job: PlannedRenditionJob) => {
    if (!known || !repeatableOutputs.has(`${job.path}/${job.format}/${job.motion}`))
      return undefined;
    // An operator can change this while the process runs, and each new worker takes it over.
    const allowed = allowedCpus(known.online);
    return allowed
      ? createHash('sha256')
          .update(canonicalJson({ renditionCode, processor: known.processor, allowed, job }))
          .digest('hex')
      : undefined;
  };
});
