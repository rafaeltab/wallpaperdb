import { describe, expect, it } from 'vitest';
import { asset, harness, jpeg, looseGate, stored } from './fixtures/materialized-reuse.js';
import { capabilityTests } from './helpers/tags.js';

describe('Materialized rendition reuse across encoding profiles', capabilityTests, () => {
  const d = jpeg('d');

  it.each([
    ['avif', 'image/avif'],
    ['gif', 'image/gif'],
  ] as const)('serves an exact stored %s output of the sdr-hq-2 profile', async (format, mime) => {
    const output = stored(
      'a',
      d,
      1920,
      1080,
      { format, mimeType: mime },
      { profileRevision: 'sdr-hq-2' }
    );
    const h = harness(asset([d], [output]));
    try {
      const outcome = await h.deliver({ w: 1920, format }, { bytes: true });
      expect(outcome).toMatchObject({
        kind: 'rendition',
        rendition: { materializedId: output.materializedId, mimeType: mime },
      });
      expect(h.jobs).toEqual([]);
    } finally {
      await h.runtime.dispose();
    }
  });

  it.each([
    ['sdr-hq-1', true],
    ['sdr-hq-2', true],
    ['sdr-hq-0', false],
  ] as const)('serves a stored output of the %s profile: %s', async (profileRevision, served) => {
    const output = stored('a', d, 1920, 1080, {}, { profileRevision });
    const h = harness(asset([d], [output]));
    try {
      const outcome = await h.deliver({ w: 1920 }, { bytes: true });
      if (outcome.kind !== 'rendition') throw new Error(`Expected rendition, got ${outcome.kind}`);
      expect(outcome.rendition.materializedId).toBe(served ? output.materializedId : undefined);
      expect(h.jobs.length).toBe(served ? 0 : 1);
    } finally {
      await h.runtime.dispose();
    }
  });

  it.each([
    ['avif', 'image/avif', 'webp', true],
    ['avif', 'image/avif', 'jpg', true],
    ['avif', 'image/avif', 'png', true],
    ['avif', 'image/avif', 'gif', true],
    ['gif', 'image/gif', 'webp', false],
    ['gif', 'image/gif', 'avif', false],
    ['png', 'image/png', 'webp', true],
    ['webp', 'image/webp', 'jpg', true],
  ] as const)(
    'converts a same-size stored %s input to %s only where its measured evidence passes',
    async (format, mimeType, output, reused) => {
      const profileRevision = format === 'avif' || format === 'gif' ? 'sdr-hq-2' : 'sdr-hq-1';
      const input = stored('a', d, 1920, 1080, { format, mimeType }, { profileRevision });
      const h = harness(asset([d], [input]));
      try {
        await h.deliver({ w: 1920, format: output }, { bytes: true });
        expect(h.jobs.map((job) => job.input?.materializedId)).toEqual([
          reused ? input.materializedId : undefined,
        ]);
      } finally {
        await h.runtime.dispose();
      }
    }
  );

  it('downscales from a stored AVIF input only under a gate its evidence passes', async () => {
    const input = stored(
      'a',
      d,
      1920,
      1080,
      { format: 'avif', mimeType: 'image/avif' },
      { profileRevision: 'sdr-hq-2' }
    );
    const strict = harness(asset([d], [input]));
    const loose = harness(asset([d], [input]), { gate: looseGate });
    try {
      await strict.deliver({ w: 1280, format: 'jpg' }, { bytes: true });
      await loose.deliver({ w: 1280, format: 'jpg' }, { bytes: true });
      expect(strict.jobs.map((job) => job.input?.materializedId)).toEqual([undefined]);
      expect(loose.jobs.map((job) => job.input?.materializedId)).toEqual([input.materializedId]);
    } finally {
      await strict.runtime.dispose();
      await loose.runtime.dispose();
    }
  });
});
