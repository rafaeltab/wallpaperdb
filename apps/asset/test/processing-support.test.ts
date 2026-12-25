import { expect, it } from 'vitest';
import { snapshotContent, supportedOutputs } from '../src/capabilities/announcements/index.js';
import { describeCapabilities } from '../src/capabilities/inspection/index.js';
import {
  initialRenditionLimits,
  processorQualification,
  type RenditionLimits,
  type SourceFacts,
} from '../src/capabilities/sources/index.js';
import { capabilityTests } from './helpers/tags.js';

const support = (limits: Partial<RenditionLimits> = {}, hdrTools = true) =>
  [...supportedOutputs(describeCapabilities({ limits, hdrTools }))].join('\n');
const current = support();

it.each([
  'maxWidth',
  'maxHeight',
  'maxPixels',
  'maxOutputBytes',
  'maxAnimationFrames',
  'maxAnimationPixels',
] as const)('is another support with another %s', capabilityTests, (limit) => {
  expect(support({ [limit]: initialRenditionLimits[limit] - 1 })).not.toBe(current);
});

it('is another support without the native HDR tools', capabilityTests, () => {
  expect(support({}, false)).not.toBe(current);
});

it('is the same support with another processing deadline', capabilityTests, () => {
  expect(support({ timeoutMs: initialRenditionLimits.timeoutMs - 1 })).toBe(current);
});

/** Reads that a support cannot see would let a changed path go unannounced. If this fails, add the
 * fact to `qualifiedFacts`, or decide by the configured limits instead of a fixed size. */
it('sees every Source fact that decides an output', capabilityTests, () => {
  const read = { still: new Set<string>(), animated: new Set<string>() };
  const recorded = (facts: SourceFacts, names: Set<string>) =>
    new Proxy(facts, {
      get: (target, name, receiver) => {
        names.add(String(name));
        return Reflect.get(target, name, receiver);
      },
    });
  const { outputs } = processorQualification(true);
  const facts = { model: 'any', width: 1, height: 1, byteLength: 1, digest: '' };
  const animation = { frames: 2, loop: 0, delaysMs: [100, 100] };
  for (const mimeType of ['image/jpeg', 'image/png', 'image/webp', 'image/avif', 'image/gif'])
    for (const range of ['sdr', 'hdr'] as const)
      for (const gamut of ['srgb', 'p3', 'rec2020'] as const)
        for (const depth of [
          { kind: 'single', bits: 8 },
          { kind: 'single', bits: 10 },
          { kind: 'single', bits: 16 },
          { kind: 'gain-map', baseBits: 8, mapBits: 8 },
        ] as const)
          for (const alpha of ['opaque', 'fractional'] as const) {
            const supplementary = { range, gamut, depth, alpha };
            const still = recorded({ ...facts, mimeType }, read.still);
            const animated = recorded({ ...facts, mimeType, animation }, read.animated);
            outputs(still, supplementary, initialRenditionLimits);
            outputs(animated, supplementary, initialRenditionLimits);
          }
  const varied = ['animation', 'hasAlpha', 'mimeType', 'orientation'];
  expect([...read.still].sort()).toEqual(varied);
  // Only the animation limits, which are part of the support, compare an animation's size.
  expect([...read.animated].sort()).toEqual([...varied, 'height', 'width'].sort());
});

it('compares snapshots by everything but their revision', capabilityTests, () => {
  const snapshot = {
    assetId: 'asset',
    revision: '1',
    terminal: false,
    nativeCoverage: [{ width: 2, height: 1 }],
    limits: [],
    capabilities: [],
  };
  const reordered = { ...snapshot, nativeCoverage: [{ height: 1, width: 2 }], revision: '2' };
  expect(snapshotContent(reordered)).toBe(snapshotContent(snapshot));
  expect(snapshotContent({ ...snapshot, nativeCoverage: [{ width: 1, height: 2 }] })).not.toBe(
    snapshotContent(snapshot)
  );
});
