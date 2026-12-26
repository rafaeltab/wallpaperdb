import syncFs from 'node:fs';
import fs, { mkdir, readFile, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { Effect, Layer, ManagedRuntime } from 'effect';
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
async function withPort<A>(options: Options, use: (port: RenditionProcessorPort) => A) {
  const unused = () => Effect.die('unused');
  const runtime = ManagedRuntime.make(
    renditionProcessorLayer({ timeoutMs: 60000, ...options }).pipe(
      Layer.provide(
        Layer.mergeAll(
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

  it('follows the CPUs an encoder may use while the process runs', async () => {
    let allowed = 'ff';
    const read = syncFs.readFileSync;
    const spy = vi
      .spyOn(syncFs, 'readFileSync')
      .mockImplementation((path, options) =>
        path === '/proc/self/status'
          ? `Name:\tnode\nCpus_allowed:\t${allowed}\n`
          : read(path, options)
      );
    syncBuiltinESMExports();
    try {
      await withPort(build, (port) => {
        const keyOf = () => port.outputKey(planned);
        const eight = keyOf();
        allowed = '1';
        const one = keyOf();
        expect(one).not.toBe(eight);
        // Which CPUs they are decides nothing.
        allowed = 'ff00,00000000';
        expect(keyOf()).toBe(eight);
        allowed = 'unreadable';
        expect(keyOf()).toBeUndefined();
      });
    } finally {
      spy.mockRestore();
      syncBuiltinESMExports();
    }
  });

  it('is shared with no other process when a library cannot be read', async () => {
    const report = vi
      .spyOn(process.report, 'getReport')
      .mockReturnValue({ sharedObjects: [join(await hdrScratchDir('libraries-'), 'gone.so')] });
    try {
      expect(await outputKey(build)).not.toBe(await outputKey(build));
    } finally {
      report.mockRestore();
    }
  });

  it('differs with the instructions of the CPU', async () => {
    const cpuinfo = await readFile('/proc/cpuinfo', 'utf8');
    const on = async (contents: string) => {
      const read = fs.readFile;
      const spy = vi
        .spyOn(fs, 'readFile')
        .mockImplementation((path, options) =>
          path === '/proc/cpuinfo' ? Promise.resolve(contents) : read(path, options)
        );
      syncBuiltinESMExports();
      try {
        return await outputKey(build);
      } finally {
        spy.mockRestore();
        syncBuiltinESMExports();
      }
    };
    const key = await outputKey(build);
    // The clock changes by the moment and decides nothing.
    expect(await on(cpuinfo.replace(/^cpu MHz.*$/gm, 'cpu MHz\t\t: 1.000'))).toBe(key);
    expect(await on(cpuinfo.replace(/^((?:flags|Features)\s*:.*) \S+$/gm, '$1'))).not.toBe(key);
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
