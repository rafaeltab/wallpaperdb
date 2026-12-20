/**
 * Observation helpers for native measurement scripts: CPU of reaped native children, sampled
 * child and whole-process memory, child threads, transient scratch bytes, distributions and the
 * environment the numbers come from. Linux only: it reads /proc and cgroup files.
 */
import { execFileSync } from 'node:child_process';
import { readdir, readFile, stat } from 'node:fs/promises';
import { availableParallelism, cpus, release, totalmem } from 'node:os';
import { join } from 'node:path';
import sharp from 'sharp';

/** Linux USER_HZ, the unit of the reaped-children CPU counters in /proc/self/stat. */
const ticksPerSecond = 100;

/** User plus system CPU of every child this process has reaped, in milliseconds. */
async function reapedChildCpuMs() {
  const stat = await readFile('/proc/self/stat', 'utf8');
  // Fields after the parenthesized command; cutime and cstime are fields 16 and 17.
  const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
  return ((Number(fields[13]) + Number(fields[14])) * 1000) / ticksPerSecond;
}

const nativeWorkerPattern = /rendition-worker|resize-worker|inspect-worker|supplementary-worker/;

async function nativeChildPids() {
  const threads = await readdir(`/proc/${process.pid}/task`);
  const groups = await Promise.all(
    threads.map((thread) =>
      readFile(`/proc/${process.pid}/task/${thread}/children`, 'utf8').catch(() => '')
    )
  );
  const pids = groups.flatMap((group) => group.trim().split(/\s+/).filter(Boolean).map(Number));
  const matched = await Promise.all(
    pids.map(async (pid) => {
      const cmdline = await readFile(`/proc/${pid}/cmdline`, 'utf8').catch(() => '');
      return nativeWorkerPattern.test(cmdline) ? pid : null;
    })
  );
  return matched.filter((pid): pid is number => pid !== null);
}

async function childStatus(pid: number) {
  const status = await readFile(`/proc/${pid}/status`, 'utf8').catch(() => '');
  const field = (name: string) => Number(new RegExp(`${name}:\\s+(\\d+)`).exec(status)?.[1] ?? 0);
  return { peakKiB: field('VmHWM'), rssKiB: field('VmRSS'), threads: field('Threads') };
}

async function directoryBytes(dir: string) {
  const entries = await readdir(dir, { recursive: true, withFileTypes: true }).catch(() => []);
  const sizes = await Promise.all(
    entries
      .filter((entry) => entry.isFile())
      .map((entry) =>
        stat(join(entry.parentPath, entry.name)).then(
          (info) => info.size,
          () => 0
        )
      )
  );
  return sizes.reduce((total, size) => total + size, 0);
}

export interface Sample {
  readonly wallMs: number;
  /** CPU of the native children reaped during the run; mixed when runs overlap. */
  readonly childCpuMs: number;
  /** CPU of this process: dispatch, staging and transfer buffering. */
  readonly processCpuMs: number;
  readonly childPeakRssMiB: number;
  /** Peak of this process's RSS plus the RSS of its live native children. */
  readonly wholePeakRssMiB: number;
  readonly childThreadsMax: number;
  readonly scratchPeakBytes: number;
  readonly childrenSeen: number;
}

export async function observe<A>(scratchDir: string, work: () => Promise<A>) {
  let childPeak = 0;
  let wholePeak = 0;
  let threads = 0;
  let scratch = 0;
  const seen = new Set<number>();
  const sampleOnce = async () => {
    let live = 0;
    for (const pid of await nativeChildPids()) {
      seen.add(pid);
      const status = await childStatus(pid);
      childPeak = Math.max(childPeak, status.peakKiB);
      threads = Math.max(threads, status.threads);
      live += status.rssKiB;
    }
    wholePeak = Math.max(wholePeak, process.memoryUsage.rss() / 1024 + live);
    scratch = Math.max(scratch, await directoryBytes(scratchDir));
  };
  let sampling = true;
  const sampler = (async () => {
    while (sampling) {
      await sampleOnce();
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  })();
  await sampleOnce();
  const cpuBefore = await reapedChildCpuMs();
  const processBefore = process.cpuUsage();
  const started = performance.now();
  let value: A;
  let wallMs: number;
  let processCpu: NodeJS.CpuUsage;
  try {
    value = await work();
    wallMs = performance.now() - started;
    processCpu = process.cpuUsage(processBefore);
  } finally {
    sampling = false;
    await sampler;
  }
  await sampleOnce();
  const sample: Sample = {
    wallMs: Math.round(wallMs),
    childCpuMs: Math.round((await reapedChildCpuMs()) - cpuBefore),
    processCpuMs: Math.round((processCpu.user + processCpu.system) / 1000),
    childPeakRssMiB: Math.round(childPeak / 1024),
    wholePeakRssMiB: Math.round(wholePeak / 1024),
    childThreadsMax: threads,
    scratchPeakBytes: scratch,
    childrenSeen: seen.size,
  };
  return { value, sample };
}

function quantile(sorted: readonly number[], q: number) {
  if (sorted.length === 0) return 0;
  return sorted[Math.min(sorted.length - 1, Math.ceil(q * sorted.length) - 1)] ?? 0;
}
/** Nearest-rank min, p50, p90, max and mean of one measured quantity. */
export function distribution(values: readonly number[]) {
  const sorted = [...values].sort((a, b) => a - b);
  const mean = sorted.reduce((total, value) => total + value, 0) / Math.max(1, sorted.length);
  return {
    n: sorted.length,
    min: sorted[0] ?? 0,
    p50: quantile(sorted, 0.5),
    p90: quantile(sorted, 0.9),
    max: sorted.at(-1) ?? 0,
    mean: Math.round(mean),
  };
}
/** Distributions of every quantity across repeated samples. */
export function summarize(samples: readonly Sample[]) {
  const of = (key: keyof Sample) => distribution(samples.map((sample) => sample[key]));
  return {
    wallMs: of('wallMs'),
    childCpuMs: of('childCpuMs'),
    processCpuMs: of('processCpuMs'),
    childPeakRssMiB: of('childPeakRssMiB'),
    wholePeakRssMiB: of('wholePeakRssMiB'),
    childThreadsMax: of('childThreadsMax'),
    scratchPeakBytes: of('scratchPeakBytes'),
  };
}

const readOptional = (path: string) =>
  readFile(path, 'utf8').then(
    (text) => text.trim(),
    () => null
  );
function commit() {
  if (process.env.MEASURED_COMMIT) return process.env.MEASURED_COMMIT;
  try {
    return execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  } catch {
    return null;
  }
}
/** The host, container limits, runtime and native build the numbers come from. */
export async function environment() {
  return {
    commit: commit(),
    cpu: cpus()[0]?.model,
    parallelism: availableParallelism(),
    memoryMiB: Math.round(totalmem() / 1048576),
    kernel: release(),
    cgroupCpuMax: await readOptional('/sys/fs/cgroup/cpu.max'),
    cgroupMemoryMax: await readOptional('/sys/fs/cgroup/memory.max'),
    node: process.version,
    sharp: sharp.versions,
  };
}
