import { execFile } from 'node:child_process';
import fs, { mkdir, readFile, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { Effect, Layer, ManagedRuntime } from 'effect';
import sharp from 'sharp';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { nativeWorkLayer } from '../src/adapters/native/index.js';
import { renditionProcessorLayer } from '../src/adapters/sources/index.js';
import {
  MaterializedBytes,
  RenditionProcessor,
  SourceBytes,
} from '../src/capabilities/sources/index.js';
import { controlledMaterializedBytes } from './fixtures/controlled-sources.js';
import { half, hdrScratchDir, job, pq10, removeHdrScratch } from './fixtures/hdr-processing.js';
import { markQualifiedBuild } from './fixtures/hdr-tools.js';
import { drivenAdapterIntegrationTests } from './helpers/tags.js';

const { readExpiresAt: _, ...planned } = job('source', Buffer.from('source'), pq10, half);

/** The output key of one job in a new process with these options. */
async function outputKey(
  options: {
    readonly renditionCode?: string;
    readonly hdrThreads?: number;
    readonly hdrToolchainDir?: string;
  },
  changes: Partial<typeof planned> = {}
) {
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
    return await runtime.runPromise(
      RenditionProcessor.use((port) => Effect.succeed(port.outputKey({ ...planned, ...changes })))
    );
  } finally {
    await runtime.dispose();
  }
}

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

  it('differs with the CPUs an encoder may use', async () => {
    const status = await readFile('/proc/self/status', 'utf8');
    const allowed = /^Cpus_allowed_list:\s*(\S+)$/m.exec(status)?.[1] ?? '';
    const allow = (cpus: string) =>
      promisify(execFile)('taskset', ['-cp', cpus, String(process.pid)]);
    const [first = ''] = allowed.split(/[-,]/);
    const key = await outputKey(build);
    await allow(first);
    try {
      expect(await outputKey(build)).not.toBe(key);
    } finally {
      await allow(allowed);
    }
    expect(await outputKey(build)).toBe(key);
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
