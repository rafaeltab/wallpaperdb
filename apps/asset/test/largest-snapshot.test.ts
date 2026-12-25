import { expect, it } from 'vitest';
import { largestSnapshot } from '../src/capabilities/announcements/index.js';
import {
  describeCapabilities,
  type InspectedAsset,
  type SupplementaryFacts,
} from '../src/capabilities/inspection/index.js';
import { capabilityTests } from './helpers/tags.js';

const sources = 16;
const maxAxis = 20000;
const describe = describeCapabilities({ hdrTools: true });
const bytes = (value: unknown) => JSON.stringify(value).length;
type Source = Pick<InspectedAsset['sources'][number], 'facts' | 'inspection'>;

/** One Source of every combination of format, motion and inspected facts. */
function everySource(): Source[] {
  const all: Source[] = [];
  const depths: SupplementaryFacts['depth'][] = [
    null,
    { kind: 'single', bits: 8 },
    { kind: 'single', bits: 10 },
    { kind: 'single', bits: 16 },
    { kind: 'gain-map', baseBits: 8, mapBits: 8 },
  ];
  for (const mimeType of ['image/jpeg', 'image/png', 'image/webp', 'image/avif', 'image/gif'])
    for (const animation of [undefined, { frames: 2, loop: 0, delaysMs: [100, 100] }])
      for (const range of [null, 'sdr', 'hdr'] as const)
        for (const gamut of [null, 'srgb', 'p3', 'rec2020'] as const)
          for (const depth of depths)
            for (const alpha of [null, 'opaque', 'binary', 'fractional'] as const)
              all.push({
                facts: {
                  model: mimeType === 'image/avif' && animation ? 'animated-hdr-pq-avif' : 'any',
                  mimeType,
                  width: 1,
                  height: 1,
                  byteLength: 1,
                  digest: '',
                  ...(animation ? { animation } : {}),
                },
                inspection: { status: 'inspected', facts: { range, gamut, depth, alpha } },
              });
  return all;
}
/** The snapshot of an Asset with the longest identity and a distinct, longest size per Source. */
const snapshotOf = (members: readonly Source[]) =>
  describe({
    assetId: 'a'.repeat(256),
    deliveryRevision: '9'.repeat(18),
    defaultSourceId: null,
    sources: members.map(({ facts, inspection }, index) => ({
      sourceId: `source_${index}`,
      facts: { ...facts, width: maxAxis - index, height: maxAxis },
      inspection,
    })),
  });

it('bounds the snapshot of every Asset the policy allows', capabilityTests, () => {
  const bound = bytes(largestSnapshot({ maxActiveSources: sources, maxAxis }));
  const all = everySource();
  const alike = all.map((source) => bytes(snapshotOf(Array(sources).fill(source))));
  const mixed = all.map((_, start) =>
    bytes(
      snapshotOf(
        Array.from({ length: sources }, (_, index) => {
          const source = all[(start + index * 151) % all.length];
          if (!source) throw new Error('Expected a Source');
          return source;
        })
      )
    )
  );
  expect(Math.max(...alike, ...mixed)).toBeLessThanOrEqual(bound);
  // Close enough to a real Asset that the bound does not refuse policies without need.
  expect(bound).toBeLessThan(3 * Math.max(...alike, ...mixed));
});

it('grows with the Sources, axis length and limits of the policy', capabilityTests, () => {
  const snapshot = largestSnapshot({
    maxActiveSources: 2,
    maxAxis: 512,
    limits: { maxWidth: 1234 },
  });
  expect(snapshot.nativeCoverage).toEqual([
    { width: 999, height: 999 },
    { width: 998, height: 999 },
  ]);
  expect(snapshot.limits).toMatchObject([
    {
      maxWidth: 1234,
      maxAnimationFrames: 10000,
      maxAnimationPixels: 50000000,
      fits: ['inside', 'contain', 'cover', 'fill'],
    },
    {
      maxWidth: 1234,
      maxAnimationFrames: 10000,
      maxAnimationPixels: 50000000,
      fits: ['inside', 'cover', 'fill'],
    },
    {
      maxWidth: 1234,
      maxAnimationFrames: 95,
      maxAnimationPixels: 25000000,
      fits: ['inside', 'cover', 'fill'],
    },
  ]);
  expect(snapshot.capabilities.filter(({ kind }) => kind === 'original-only')).toHaveLength(2);
  const covered = snapshot.capabilities.flatMap(({ coverage }) => coverage);
  expect(new Set(covered.map(({ nativeIndex }) => nativeIndex))).toEqual(new Set([0, 1]));
});
