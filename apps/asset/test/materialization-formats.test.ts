import { describe, expect, it } from 'vitest';
import {
  customTargets,
  harness,
  jpeg,
  png,
  request,
  wallpaper,
} from './fixtures/materialization-harness.js';
import { capabilityTests } from './helpers/tags.js';

describe('materialization of AVIF and GIF targets', capabilityTests, () => {
  it('stores AVIF and GIF targets with the sdr-hq-2 profile', async () => {
    const asset = harness(wallpaper([jpeg('source_a', 2560, 1440)]), {
      configuration: customTargets(
        { w: 1280, h: 720, format: 'avif', range: 'sdr', gamut: 'srgb' },
        { w: 1280, h: 720, format: 'gif', range: 'sdr', gamut: 'srgb' }
      ),
    });
    try {
      await asset.run();
      expect(
        (await asset.report()).map(({ target, outcome }) => [request(target).format, outcome.kind])
      ).toEqual([
        ['avif', 'materialized'],
        ['gif', 'materialized'],
      ]);
      expect(asset.jobs.map(({ format, storedProfile }) => [format, storedProfile])).toEqual([
        ['avif', 'sdr-hq-2'],
        ['gif', 'sdr-hq-2'],
      ]);
    } finally {
      await asset.dispose();
    }
  });

  it.each([
    [
      'fractional alpha',
      { alpha: 'fractional', depth: { kind: 'single', bits: 8 } },
      'gif-fractional-alpha',
      'webp',
    ],
    [
      '16-bit precision',
      { alpha: 'opaque', depth: { kind: 'single', bits: 16 } },
      'gif-precision',
      'jpg',
    ],
  ] as const)(
    'reports a GIF target of a Source with %s as inapplicable',
    async (_, facts, reason, other) => {
      const source = png('source_a', 2560, 1440, facts.alpha !== 'opaque');
      const asset = harness(
        wallpaper([source], {
          status: 'inspected',
          facts: { range: 'sdr', gamut: 'srgb', ...facts },
        }),
        {
          configuration: customTargets(
            { w: 1280, h: 720, format: 'gif', range: 'sdr', gamut: 'srgb' },
            { w: 1280, h: 720, format: other, range: 'sdr', gamut: 'srgb' }
          ),
        }
      );
      try {
        await asset.run();
        expect(
          (await asset.report()).map(({ target, outcome }) => [request(target).format, outcome])
        ).toEqual([
          ['gif', { kind: 'inapplicable', reason }],
          [other, expect.objectContaining({ kind: 'materialized' })],
        ]);
        expect(asset.jobs.map((job) => job.format)).toEqual([other]);
      } finally {
        await asset.dispose();
      }
    }
  );
});
