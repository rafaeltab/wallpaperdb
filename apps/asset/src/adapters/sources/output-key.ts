import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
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

/** The vendor and instructions of each online CPU of the machine, by number. Encoders choose their
 * code by the instructions, and a vendor chooses what the approximate ones return. The model is
 * left out: it changed no output, and the cores of one machine may differ in it. */
async function onlineCpus(): Promise<ReadonlyMap<number, string>> {
  const facts = /^(?:vendor_id|flags|Features)\s*:.*$/gm;
  const cpuinfo = await readFile('/proc/cpuinfo', 'utf8');
  return new Map(
    cpuinfo.split(/\n\s*\n/).flatMap((cpu) => {
      const number = /^processor\s*:\s*(\d+)$/m.exec(cpu)?.[1];
      return number ? [[Number(number), (cpu.match(facts) ?? []).join('\n')] as const] : [];
    })
  );
}

/** The CPUs this process may run on, or why there is no key for them. An AVIF encoder divides an
 * image by their count and not by Sharp's concurrency. Node's own count is lower under a CPU
 * quota, which the encoder does not see. */
function allowedCpus(
  online: ReadonlyMap<number, string>
):
  | { readonly kind: 'equal'; readonly count: number; readonly instructions: string }
  | { readonly kind: 'unkeyed'; readonly reason: string } {
  let mask = 0n;
  try {
    const status = readFileSync('/proc/self/status', 'utf8');
    const digits = /^Cpus_allowed:\s*([\da-f,]+)$/m.exec(status)?.[1] ?? '0';
    mask = BigInt(`0x${digits.replaceAll(',', '')}`);
  } catch {
    // An empty mask gives no key.
  }
  // The mask may also name CPUs that are not online.
  const allowed = [...online].filter(([number]) => (mask >> BigInt(number)) & 1n);
  const [instructions, ...others] = new Set(allowed.map(([, fact]) => fact));
  if (!instructions) return { kind: 'unkeyed', reason: 'allowed CPUs could not be read' };
  return others.length
    ? { kind: 'unkeyed', reason: 'allowed CPUs have different instructions' }
    : { kind: 'equal', count: allowed.length, instructions };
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

const encodesAgain = (reason: string, cause?: unknown) =>
  Effect.logWarning('Every rendition recheck encodes again', { reason, cause });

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
    Effect.tap(({ online }) => {
      const allowed = allowedCpus(online);
      return allowed.kind === 'equal'
        ? Effect.logInfo('Rendition rechecks are confirmed without encoding', {
            cpus: allowed.count,
          })
        : encodesAgain(allowed.reason);
    }),
    Effect.catch((cause) =>
      encodesAgain('a file that decides the output could not be read', cause).pipe(
        Effect.as(undefined)
      )
    )
  );
  return (job: PlannedRenditionJob) => {
    if (!known || !repeatableOutputs.has(`${job.path}/${job.format}/${job.motion}`))
      return undefined;
    // An operator can change this while the process runs, and each new worker takes it over.
    const allowed = allowedCpus(known.online);
    return allowed.kind === 'equal'
      ? createHash('sha256')
          .update(canonicalJson({ renditionCode, processor: known.processor, allowed, job }))
          .digest('hex')
      : undefined;
  };
});
