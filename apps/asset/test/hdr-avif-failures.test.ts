import { chmod, mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Cause, Effect, Exit, Fiber } from 'effect';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { NativeWork } from '../src/adapters/native/index.js';
import { RenditionProcessor } from '../src/capabilities/sources/index.js';
import { hdrChart } from './fixtures/hdr-color.js';
import {
  chartSource,
  createRuntime,
  half,
  hdrScratchDir,
  job,
  pq10,
  removeHdrScratch,
} from './fixtures/hdr-processing.js';
import { encodeAvif, hdrToolchainDir } from './fixtures/hdr-tools.js';
import { drivenAdapterIntegrationTests } from './helpers/tags.js';

afterEach(removeHdrScratch);

/** A toolchain of the qualified revision whose first tool records its process and never
 * finishes, so a test can observe that process being killed. */
async function stalledToolchain() {
  const dir = await hdrScratchDir('hdr-stalled-toolchain-');
  await mkdir(join(dir, 'bin'));
  await writeFile(join(dir, 'revision'), 'hdr-toolchain-1\n');
  for (const tool of ['avifdec', 'avifenc', 'ffmpeg']) {
    const path = join(dir, 'bin', tool);
    await writeFile(path, `#!/bin/sh\necho $$ > '${join(dir, 'pid')}'\nexec /bin/sleep 1000\n`);
    await chmod(path, 0o755);
  }
  const toolProcess = () =>
    vi.waitFor(
      async () => {
        const pid = Number.parseInt(await readFile(join(dir, 'pid'), 'utf8'), 10);
        expect(pid).toBeGreaterThan(0);
        return pid;
      },
      { timeout: 5000, interval: 10 }
    );
  return { dir, toolProcess };
}

function alive(pid: number) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

describe('native same-transfer HDR AVIF processing failures', drivenAdapterIntegrationTests, () => {
  it('kills and reaps the running tool on cancellation, frees its native slot and cleans staging', async () => {
    const stalled = await stalledToolchain();
    const { runtime, stagingDir } = await createRuntime(stalled.dir, 60000, 1);
    try {
      const body = await chartSource(pq10);
      const fiber = runtime.runFork(
        RenditionProcessor.use((p) => p.process(job('cancelled', body, pq10, half)))
      );
      const pid = await stalled.toolProcess();
      expect(alive(pid)).toBe(true);
      await runtime.runPromise(Fiber.interrupt(fiber));
      expect(alive(pid)).toBe(false);
      await runtime.runPromise(
        NativeWork.use((native) => native.run('foreground', Effect.void)).pipe(
          Effect.timeout('2 seconds')
        )
      );
      expect(await readdir(stagingDir)).toEqual([]);
    } finally {
      await runtime.dispose();
    }
  });

  it('kills and reaps the running tool at the deadline with a typed failure', async () => {
    const stalled = await stalledToolchain();
    const { runtime, stagingDir } = await createRuntime(stalled.dir, 400);
    try {
      const body = await chartSource(pq10);
      const pending = runtime.runPromiseExit(
        RenditionProcessor.use((p) => p.process(job('deadline', body, pq10, half)))
      );
      const pid = await stalled.toolProcess();
      const exit = await pending;
      if (!Exit.isFailure(exit)) throw new Error('Expected a deadline failure');
      expect(Cause.squash(exit.cause)).toMatchObject({
        _tag: 'SourceFailure',
        operation: 'resize-rendition',
        cause: 'timeout',
        bound: 'deadline',
      });
      expect(Cause.squash(exit.cause)).not.toHaveProperty('persistent');
      expect(alive(pid)).toBe(false);
      expect(await readdir(stagingDir)).toEqual([]);
    } finally {
      await runtime.dispose();
    }
  });

  it('kills and reaps the running tool on shutdown and cleans staging', async () => {
    const stalled = await stalledToolchain();
    const { runtime, stagingDir } = await createRuntime(stalled.dir);
    const body = await chartSource(pq10);
    const pending = runtime.runPromiseExit(
      RenditionProcessor.use((p) => p.process(job('shutdown', body, pq10, half)))
    );
    const pid = await stalled.toolProcess();
    await runtime.dispose();
    expect(Exit.isFailure(await pending)).toBe(true);
    expect(alive(pid)).toBe(false);
    expect(await readdir(stagingDir)).toEqual([]);
  });

  it('reports output beyond the encoded cap and removes its staging', async () => {
    const { runtime, stagingDir } = await createRuntime();
    try {
      const body = await chartSource(pq10);
      const result = await runtime.runPromise(
        RenditionProcessor.use((p) =>
          p.process({ ...job('capped', body, pq10, half), maxOutputBytes: 64 })
        )
      );
      expect(result).toEqual({ kind: 'output-limit-exceeded' });
      expect(await readdir(stagingDir)).toEqual([]);
    } finally {
      await runtime.dispose();
    }
  });

  it('rejects Source bytes that differ from their facts as a persistent failure', async () => {
    const { runtime, stagingDir } = await createRuntime();
    try {
      const base = job('tampered', await chartSource(pq10), pq10, half);
      const failed = await runtime.runPromise(
        RenditionProcessor.use((p) =>
          p.process({ ...base, sourceFacts: { ...base.sourceFacts, digest: 'f'.repeat(64) } })
        ).pipe(Effect.flip)
      );
      expect(failed).toMatchObject({ operation: 'resize-rendition', persistent: true });
      expect(await readdir(stagingDir)).toEqual([]);
    } finally {
      await runtime.dispose();
    }
  });

  it('rejects a Source whose actual encoding is not the one its job describes', async () => {
    const { runtime, stagingDir } = await createRuntime();
    try {
      const eightBit = await chartSource({ ...pq10, bits: 8 });
      const sdr = await encodeAvif(hdrChart(false), {
        primaries: 1,
        transfer: 13,
        matrix: 0,
        bits: 10,
        alpha: false,
      });
      const profiled = await chartSource(pq10, 0, true, { icc: true });
      for (const [id, body] of [
        ['wrong-depth', eightBit],
        ['sdr-transfer', sdr],
        ['icc-profile', profiled],
        ['not-avif', Buffer.from('not an AVIF file')],
      ] as const) {
        const failed = await runtime.runPromise(
          RenditionProcessor.use((p) => p.process(job(id, body, pq10, half))).pipe(Effect.flip)
        );
        expect(failed, id).toMatchObject({ operation: 'resize-rendition', persistent: true });
      }
      expect(await readdir(stagingDir)).toEqual([]);
    } finally {
      await runtime.dispose();
    }
  });

  it('keeps a failure on generated intermediates retryable', async () => {
    const dir = await hdrScratchDir('hdr-failing-resize-');
    await mkdir(join(dir, 'bin'));
    await writeFile(join(dir, 'revision'), 'hdr-toolchain-1\n');
    for (const tool of ['avifdec', 'avifenc', 'ffmpeg']) {
      const real = join(hdrToolchainDir, 'bin', tool);
      const path = join(dir, 'bin', tool);
      await writeFile(
        path,
        tool === 'ffmpeg' ? '#!/bin/sh\nexit 1\n' : `#!/bin/sh\nexec '${real}' "$@"\n`
      );
      await chmod(path, 0o755);
    }
    const { runtime, stagingDir } = await createRuntime(dir);
    try {
      const body = await chartSource(pq10);
      const failed = await runtime.runPromise(
        RenditionProcessor.use((p) => p.process(job('host-fault', body, pq10, half))).pipe(
          Effect.flip
        )
      );
      expect(failed).toMatchObject({ _tag: 'SourceFailure', operation: 'resize-rendition' });
      expect(failed).not.toHaveProperty('persistent');
      expect(await readdir(stagingDir)).toEqual([]);
    } finally {
      await runtime.dispose();
    }
  });

  it('leaves HDR unqualified and refuses its jobs without the qualified toolchain build', async () => {
    const otherBuild = await hdrScratchDir('hdr-other-toolchain-');
    await writeFile(join(otherBuild, 'revision'), 'hdr-toolchain-0\n');
    const body = await chartSource(pq10);
    const hdrJob = job('no-toolchain', body, pq10, half);
    const supplementary = {
      range: 'hdr',
      gamut: 'rec2020',
      depth: { kind: 'single', bits: 10 },
      alpha: 'opaque',
    } as const;
    const limits = { maxAnimationFrames: 100, maxAnimationPixels: 1_000_000 };
    for (const dir of [undefined, otherBuild]) {
      const { runtime } = await createRuntime(dir ?? '');
      try {
        const processor = await runtime.runPromise(
          RenditionProcessor.use((p) => Effect.succeed(p))
        );
        expect(processor.qualification.outputs(hdrJob.sourceFacts, supplementary, limits)).toEqual(
          []
        );
        const failed = await runtime.runPromise(processor.process(hdrJob).pipe(Effect.flip));
        expect(failed).toMatchObject({ operation: 'unsupported-path', persistent: true });
      } finally {
        await runtime.dispose();
      }
    }
    const { runtime } = await createRuntime();
    try {
      const processor = await runtime.runPromise(RenditionProcessor.use((p) => Effect.succeed(p)));
      expect(
        processor.qualification.outputs(hdrJob.sourceFacts, supplementary, limits)
      ).toHaveLength(1);
    } finally {
      await runtime.dispose();
    }
  });
});
