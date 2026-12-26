import syncFs from 'node:fs';
import fs, { mkdir, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { Effect, Layer, Logger, ManagedRuntime } from 'effect';
import sharp from 'sharp';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { nativeWorkLayer } from '../src/adapters/native/index.js';
import { renditionProcessorLayer } from '../src/adapters/sources/index.js';
import {
  MaterializedBytes,
  RenditionProcessor,
  type RenditionProcessorPort,
  SourceBytes,
} from '../src/capabilities/sources/index.js';
import { outputKeyContract } from './contracts/output-key.js';
import { controlledMaterializedBytes } from './fixtures/controlled-sources.js';
import { half, hdrScratchDir, job, pq10, removeHdrScratch } from './fixtures/hdr-processing.js';
import { markQualifiedBuild } from './fixtures/hdr-tools.js';
import { drivenAdapterIntegrationTests } from './helpers/tags.js';

const { readExpiresAt: _, ...planned } = job('source', Buffer.from('source'), pq10, half);

interface Options {
  readonly renditionCode?: string;
  readonly hdrThreads?: number;
  readonly hdrToolchainDir?: string;
}

/** Uses the processor of a new process with these options. */
async function withPort<A>(
  options: Options,
  use: (port: RenditionProcessorPort) => A,
  logs: string[] = []
) {
  const unused = () => Effect.die('unused');
  const runtime = ManagedRuntime.make(
    renditionProcessorLayer({ timeoutMs: 60000, ...options }).pipe(
      Layer.provide(
        Layer.mergeAll(
          Logger.layer([Logger.map(Logger.formatJson, (line) => logs.push(line))]),
          nativeWorkLayer({ maxFiles: 2, maxBackgroundFiles: 1 }),
          Layer.succeed(SourceBytes, { put: unused, prepare: unused, read: unused }),
          Layer.succeed(MaterializedBytes, controlledMaterializedBytes())
        )
      )
    )
  );
  try {
    return use(await runtime.runPromise(RenditionProcessor));
  } finally {
    await runtime.dispose();
  }
}

const outputKey = (options: Options, changes?: Partial<typeof planned>) =>
  withPort(options, (port) => port.outputKey({ ...planned, ...changes }));

/** The `/proc/cpuinfo` of 16 CPUs whose cores alternate between two models. */
const machine = (flags: (number: number) => string) =>
  [...Array(16).keys()]
    .map(
      (n) =>
        `processor\t: ${n}\nmodel\t\t: ${n % 2}\ncpu MHz\t\t: ${n}.5\nflags\t\t: ${flags(n)}\n\n`
    )
    .join('');

/** Runs on a machine with this `/proc/cpuinfo`, and lets the run set the mask of allowed CPUs. */
async function onMachine(
  cpuinfo: string | undefined,
  run: (allow: (mask: string) => void) => Promise<void>
) {
  const read = fs.readFile;
  const readSync = syncFs.readFileSync;
  let allowed = '';
  const spies = [
    vi
      .spyOn(fs, 'readFile')
      .mockImplementation((path, options) =>
        path === '/proc/cpuinfo'
          ? cpuinfo === undefined
            ? Promise.reject(new Error('ENOENT'))
            : Promise.resolve(cpuinfo)
          : read(path, options)
      ),
    vi
      .spyOn(syncFs, 'readFileSync')
      .mockImplementation((path, options) =>
        path === '/proc/self/status'
          ? `Name:\tnode\nCpus_allowed:\t${allowed}\n`
          : readSync(path, options)
      ),
  ];
  syncBuiltinESMExports();
  try {
    await run((mask) => {
      allowed = mask;
    });
  } finally {
    for (const spy of spies) spy.mockRestore();
    syncBuiltinESMExports();
  }
}

outputKeyContract(drivenAdapterIntegrationTests, (use) =>
  withPort({ renditionCode: 'build-1' }, use)
);

describe('the output key of a rendition job', drivenAdapterIntegrationTests, () => {
  const build = { renditionCode: 'build-1' };
  afterEach(removeHdrScratch);

  it('is equal in every process of one build', async () => {
    expect(await outputKey(build)).toBe(await outputKey(build));
  });

  it('differs with the job, code, settings and libraries', async () => {
    const libraries = sharp.versions as { vips: string };
    const { vips } = libraries;
    const keys = [
      await outputKey(build),
      await outputKey(build, { width: 47 }),
      await outputKey(build, { maxOutputBytes: 1 }),
      await outputKey({ renditionCode: 'build-2' }),
      await outputKey({ ...build, hdrThreads: 2 }),
    ];
    libraries.vips = 'other';
    try {
      keys.push(await outputKey(build));
    } finally {
      libraries.vips = vips;
    }
    expect(new Set(keys).size).toBe(keys.length);
  });

  it('differs with the threads and vector instructions encoders may use', async () => {
    const threads = sharp.concurrency();
    const simd = sharp.simd();
    const keys = [await outputKey(build)];
    try {
      sharp.concurrency(threads + 1);
      keys.push(await outputKey(build));
      sharp.concurrency(threads);
      sharp.simd(!simd);
      keys.push(await outputKey(build));
    } finally {
      sharp.concurrency(threads);
      sharp.simd(simd);
    }
    expect(new Set(keys).size).toBe(keys.length);
  });

  it('follows the CPUs this process may use while it runs', async () => {
    const flags = (n: number) => (n < 8 ? 'sse2 avx2' : 'sse2');
    await onMachine(machine(flags), async (allow) => {
      await withPort(build, (port) => {
        const on = (mask: string) => {
          allow(mask);
          return port.outputKey(planned);
        };
        const key = on('00ff');
        expect(key).toBeDefined();
        expect(on('0001')).not.toBe(key);
        expect(on('ff00')).not.toBe(key);
        expect(on('0003')).toBe(on('000c'));
        // CPUs that are not online run nothing.
        expect(on('ffffffff,000000ff')).toBe(key);
        // Which of two kinds of CPU encodes a job is chance.
        expect(on('ffff')).toBeUndefined();
        expect(on('unreadable')).toBeUndefined();
      });
    });
  });

  it.each([
    ['CPUs that differ only in model', '00ff', 'Rendition rechecks are confirmed'],
    ['CPUs with different instructions', 'ffff', 'allowed CPUs have different instructions'],
    ['CPUs that cannot be read', 'unreadable', 'allowed CPUs could not be read'],
  ])('says at startup whether rechecks are confirmed on %s', async (_, mask, line) => {
    const flags = (n: number) => (n < 8 ? 'sse2 avx2' : 'sse2');
    await onMachine(machine(flags), async (allow) => {
      allow(mask);
      const logs: string[] = [];
      const key = await withPort(build, (port) => port.outputKey(planned), logs);
      expect(logs).toEqual([expect.stringContaining(line)]);
      expect(key !== undefined).toBe(mask === '00ff');
    });
  });

  it('is absent on a system that does not describe its CPUs', async () => {
    await onMachine(undefined, async (allow) => {
      allow('00ff');
      const logs: string[] = [];
      expect(await withPort(build, (port) => port.outputKey(planned), logs)).toBeUndefined();
      expect(logs).toEqual([expect.stringContaining('Every rendition recheck encodes again')]);
    });
  });

  it('is absent when a library cannot be read, and says so', async () => {
    const report = vi
      .spyOn(process.report, 'getReport')
      .mockReturnValue({ sharedObjects: [join(await hdrScratchDir('libraries-'), 'gone.so')] });
    try {
      const logs: string[] = [];
      expect(await withPort(build, (port) => port.outputKey(planned), logs)).toBeUndefined();
      expect(logs).toEqual([expect.stringMatching(/could not be read.*gone\.so/)]);
    } finally {
      report.mockRestore();
    }
  });

  it('differs with the bytes of a loaded library, wherever it is', async () => {
    const dir = await hdrScratchDir('libraries-');
    const loaded = async (name: string, bytes: string) => {
      const path = join(dir, name);
      await writeFile(path, bytes);
      const report = vi
        .spyOn(process.report, 'getReport')
        .mockReturnValue({ sharedObjects: ['linux-vdso.so.1', path] });
      try {
        return await outputKey(build);
      } finally {
        report.mockRestore();
      }
    };
    const key = await loaded('libvips.so', 'first build');
    expect(await loaded('moved.so', 'first build')).toBe(key);
    expect(await loaded('libvips.so', 'second build')).not.toBe(key);
  });

  it('differs with the bytes of the HDR tools', async () => {
    const withEncoder = async (bytes: string) => {
      const hdrToolchainDir = await hdrScratchDir('tools-');
      await markQualifiedBuild(hdrToolchainDir);
      await mkdir(join(hdrToolchainDir, 'bin'));
      for (const tool of ['avifdec', 'avifenc', 'ffmpeg'])
        await writeFile(
          join(hdrToolchainDir, 'bin', tool),
          tool === 'avifenc' ? bytes : 'unchanged'
        );
      return outputKey({ ...build, hdrToolchainDir });
    };
    const key = await withEncoder('first build');
    expect(await withEncoder('first build')).toBe(key);
    expect(await withEncoder('second build')).not.toBe(key);
  });

  it('is shared with no other process when the build is unknown', async () => {
    expect(await outputKey({})).not.toBe(await outputKey({}));
  });
});
