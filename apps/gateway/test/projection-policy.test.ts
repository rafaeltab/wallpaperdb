import { DateTime } from 'effect';
import { describe, expect, it } from 'vitest';
import {
  compatibleMeasurements,
  tombstoneCutoffs,
  tombstoneSweepInterval,
} from '../src/capabilities/projection/index.js';
import { buildAssetColorsMeasured } from './dsl/domain/events.js';
import { capabilityTests } from './tags.js';

const valid = buildAssetColorsMeasured('asset', 'source');
// The frozen red descriptor measures anchor 4 at every cutoff; anchor 0 is unmeasured.
const measuredAnchor = 4;
const strictest = valid.descriptor.layers.length - 1;

type MeasuredLayer = (typeof valid.descriptor.layers)[number];

function withLayer(level: number, change: (layer: MeasuredLayer) => Partial<MeasuredLayer>) {
  return {
    descriptor: {
      ...valid.descriptor,
      layers: valid.descriptor.layers.map((layer, index) =>
        index === level ? { ...layer, ...change(layer) } : layer
      ),
    },
  };
}

function withAnchor({
  level,
  anchor,
  coverage,
  quality,
}: {
  level: number;
  anchor: number;
  coverage: number;
  quality: number;
}) {
  return withLayer(level, (layer) => ({
    coverage: layer.coverage.map((value, index) => (index === anchor ? coverage : value)),
    quality: layer.quality.map((value, index) => (index === anchor ? quality : value)),
  }));
}

function withNamed(named: Record<string, { coverage: number; quality: number }>) {
  return { descriptor: { ...valid.descriptor, named: { ...valid.descriptor.named, ...named } } };
}

function withoutRed(replacement: Record<string, { coverage: number; quality: number }>) {
  const { red: _red, ...named } = valid.descriptor.named;
  return { descriptor: { ...valid.descriptor, named: { ...named, ...replacement } } };
}

describe('Projection policy', capabilityTests, () => {
  it.each([
    ['an unsupported version', { descriptor: { ...valid.descriptor, version: 'unsupported' } }],
    ['no layers', { descriptor: { ...valid.descriptor, layers: [] } }],
    ['another sample count', { descriptor: { ...valid.descriptor, sampleCount: 1 } }],
    ['no named features', { descriptor: { ...valid.descriptor, named: {} } }],
    ['an additional named feature', withNamed({ crimson: { coverage: 0, quality: 0 } })],
    [
      'an unknown named feature in place of a required one',
      withoutRed({ crimson: valid.descriptor.named.red }),
    ],
    ['a fractional named coverage', withNamed({ red: { coverage: 0.5, quality: 1 } })],
    ['a negative named coverage', withNamed({ red: { coverage: -1, quality: 1 } })],
    ['a named coverage above the whole image', withNamed({ red: { coverage: 10001, quality: 1 } })],
    ['a negative named quality', withNamed({ red: { coverage: 10000, quality: -0.5 } })],
    ['a named quality above one', withNamed({ red: { coverage: 10000, quality: 1.5 } })],
    ['a named quality wider than float32', withNamed({ red: { coverage: 10000, quality: 0.7 } })],
    ['a stricter cutoff on the first layer', withLayer(0, () => ({ cutoff: 0.25 }))],
    ['a weaker cutoff on the strictest layer', withLayer(strictest, () => ({ cutoff: 0.75 }))],
    ['an empty coverage layer', withLayer(0, () => ({ coverage: [] }))],
    [
      'a coverage layer missing its last anchor',
      withLayer(strictest, (layer) => ({ coverage: layer.coverage.slice(0, -1) })),
    ],
    ['an empty quality layer', withLayer(0, () => ({ quality: [] }))],
    [
      'a quality layer with an extra anchor',
      withLayer(strictest, (layer) => ({ quality: [...layer.quality, 0] })),
    ],
    ['a negative layer coverage', withAnchor({ level: 0, anchor: 0, coverage: -1, quality: 0 })],
    [
      'a layer quality that is not a number',
      withAnchor({ level: 0, anchor: 0, coverage: 0, quality: Number.NaN }),
    ],
    [
      'a layer quality wider than float32',
      withAnchor({ level: 0, anchor: measuredAnchor, coverage: 10000, quality: 0.123 }),
    ],
    ['quality without coverage', withAnchor({ level: 0, anchor: 0, coverage: 0, quality: 1 })],
    [
      'coverage that grows at a stricter cutoff',
      withAnchor({ level: strictest, anchor: 0, coverage: 100, quality: 1 }),
    ],
    [
      'coverage whose quality misses its cutoff',
      withAnchor({ level: strictest, anchor: measuredAnchor, coverage: 10000, quality: 0.5 }),
    ],
    ['another anchor bank', { provenance: { ...valid.provenance, anchorsSha256: 'unsupported' } }],
    [
      'another reference commit',
      { provenance: { ...valid.provenance, referenceCommit: 'unsupported' } },
    ],
    [
      'an original hash longer than SHA-256',
      { provenance: { ...valid.provenance, originalSha256: 'a'.repeat(65) } },
    ],
    [
      'an original hash shorter than SHA-256',
      { provenance: { ...valid.provenance, originalSha256: 'a'.repeat(63) } },
    ],
    [
      'an original hash with uppercase hex',
      { provenance: { ...valid.provenance, originalSha256: 'A'.repeat(64) } },
    ],
  ])('rejects %s', (_name, invalid) => {
    expect(compatibleMeasurements({ ...valid, ...invalid })).toBe(false);
  });

  it('accepts valid measurements, float32 cutoff rounding, and zero-coverage named strength', () => {
    expect(compatibleMeasurements(valid)).toBe(true);
    expect(
      compatibleMeasurements({
        ...valid,
        ...withAnchor({
          level: strictest,
          anchor: measuredAnchor,
          coverage: 10000,
          quality: Math.fround(0.9),
        }),
      })
    ).toBe(true);
    expect(
      compatibleMeasurements({
        ...valid,
        ...withNamed({ monochromatic: { coverage: 0, quality: 1 } }),
      })
    ).toBe(true);
  });

  it('computes 14-day tombstone and 28-day ended-Asset cutoffs from a fixed instant', () => {
    const now = DateTime.makeUnsafe('2026-03-15T12:34:56.789Z');
    expect(tombstoneCutoffs(now)).toEqual({
      tombstonesBefore: '2026-03-01T12:34:56.789Z',
      endedAssetsBefore: '2026-02-15T12:34:56.789Z',
    });
  });

  it('schedules tombstone sweeps every hour', () => {
    expect(tombstoneSweepInterval).toBe('1 hour');
  });
});
