import { Effect, Layer, ManagedRuntime } from 'effect';
import sharp from 'sharp';
import { describe, expect, it } from 'vitest';
import { nativeWorkLayer } from '../src/adapters/native/index.js';
import { renditionProcessorLayer } from '../src/adapters/sources/index.js';
import {
  MaterializedBytes,
  RenditionProcessor,
  SourceBytes,
} from '../src/capabilities/sources/index.js';
import { controlledMaterializedBytes } from './fixtures/controlled-sources.js';
import { half, job, pq10 } from './fixtures/hdr-processing.js';
import { drivenAdapterIntegrationTests } from './helpers/tags.js';

const { readExpiresAt: _, ...planned } = job('source', Buffer.from('source'), pq10, half);

/** The output key of one job in a new process with these options. */
async function outputKey(
  options: { readonly renditionCode?: string; readonly hdrThreads?: number },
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

  it('is shared with no other process when the build is unknown', async () => {
    expect(await outputKey({})).not.toBe(await outputKey({}));
  });
});
