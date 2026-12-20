import { describe, expect, it } from 'vitest';
import {
  decideMaterialization,
  initialRenditionLimits,
  normalizeRenditionRequest,
  type RenditionQualification,
} from '../src/capabilities/sources/index.js';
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
  it('stores AVIF and GIF targets with sdr-hq-2 and keeps JPEG on sdr-hq-1', async () => {
    const asset = harness(wallpaper([jpeg('source_a', 2560, 1440)]), {
      configuration: customTargets(
        { w: 1280, h: 720, format: 'avif', range: 'sdr', gamut: 'srgb' },
        { w: 1280, h: 720, format: 'gif', range: 'sdr', gamut: 'srgb' },
        { w: 1280, h: 720, format: 'jpg', range: 'sdr', gamut: 'srgb' }
      ),
    });
    try {
      await asset.run();
      expect(
        (await asset.report()).map(({ target, outcome }) => [request(target).format, outcome.kind])
      ).toEqual([
        ['avif', 'materialized'],
        ['gif', 'materialized'],
        ['jpg', 'materialized'],
      ]);
      expect(asset.jobs.map(({ format, storedProfile }) => [format, storedProfile])).toEqual([
        ['avif', 'sdr-hq-2'],
        ['gif', 'sdr-hq-2'],
        ['jpg', 'sdr-hq-1'],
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

  /** One GIF target of a PNG Source with these inspected alpha and gamut facts. */
  async function gifOutcome(
    alpha: 'binary' | 'fractional',
    gif: Record<string, unknown>,
    gamut: 'srgb' | 'p3' = 'srgb'
  ) {
    const asset = harness(
      wallpaper([png('source_a', 2560, 1440, true)], {
        status: 'inspected',
        facts: { range: 'sdr', gamut, depth: { kind: 'single', bits: 8 }, alpha },
      }),
      { configuration: customTargets({ w: 1280, h: 720, format: 'gif', range: 'sdr', ...gif }) }
    );
    try {
      await asset.run();
      return (await asset.report()).map(({ outcome }) => outcome);
    } finally {
      await asset.dispose();
    }
  }

  it.each([
    ['binary alpha', 'binary', {}],
    ['fractional alpha on a background color', 'fractional', { transparency: '#ffffff' }],
  ] as const)('stores a GIF of a Source with %s', async (_, alpha, request) => {
    expect(await gifOutcome(alpha, { gamut: 'srgb', ...request })).toEqual([
      expect.objectContaining({ kind: 'materialized' }),
    ]);
  });

  it('reports fractional alpha that a coerced GIF would threshold', async () => {
    expect(await gifOutcome('fractional', { gamut: 'srgb', transparency: 'coerce' })).toEqual([
      { kind: 'inapplicable', reason: 'gif-fractional-alpha' },
    ]);
  });

  it('blames no alpha for a GIF that its gamut leaves unserved', async () => {
    expect(await gifOutcome('fractional', { gamut: 'inherit' }, 'p3')).toEqual([
      { kind: 'inapplicable', reason: 'no-qualified-path' },
    ]);
  });

  it.each([
    [8, 'generate'],
    [10, 'inapplicable'],
  ] as const)('plans a GIF of the %i-bit SDR base of a gain-map Source: %s', (baseBits, kind) => {
    // Qualifies only the embedded SDR base, which the default qualification does not offer.
    const embeddedBase: RenditionQualification = {
      qualify: ({ target }) =>
        target.range === 'sdr'
          ? {
              path: 'embedded-sdr-base',
              format: target.format,
              mimeType: `image/${target.format}`,
              motion: 'static',
              range: 'sdr',
              gamut: target.gamut,
              depth: { kind: 'single', bits: 8 },
              alpha: 'opaque',
              gamutOperation: 'keep',
              alphaOperation: { kind: 'keep' },
            }
          : undefined,
      mayQualify: () => true,
      outputs: () => [],
    };
    const parsed = normalizeRenditionRequest({ w: 1280, h: 720, format: 'gif', range: 'sdr' });
    if (parsed.kind !== 'valid') throw new Error(parsed.reason);
    const state = wallpaper([jpeg('source_a', 2560, 1440)], {
      status: 'inspected',
      facts: {
        range: 'hdr',
        gamut: 'srgb',
        depth: { kind: 'gain-map', baseBits, mapBits: 8 },
        alpha: 'opaque',
      },
    });
    expect(
      decideMaterialization(state, parsed.request, initialRenditionLimits, embeddedBase, 0)
    ).toMatchObject(
      kind === 'generate'
        ? {
            kind,
            profile: 'sdr-hq-2',
            provenance: { path: 'embedded-sdr-base', sdrPrecedence: 'embedded-sdr-base' },
          }
        : { kind, reason: 'gif-precision' }
    );
  });
});
