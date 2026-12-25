import type { SourceFacts, SupplementaryFacts } from '../sources/index.js';

const mimeTypes = ['image/jpeg', 'image/png', 'image/webp', 'image/avif', 'image/gif'];
const timed = (delayMs: number) => ({ frames: 2, loop: 0, delaysMs: [delayMs, delayMs] });
const animations = [undefined, timed(100)];
const ranges = [null, 'sdr', 'hdr'] as const;
const gamuts = [null, 'srgb', 'p3', 'rec2020'] as const;
const alphas = [null, 'opaque', 'binary', 'fractional'] as const;
const bits = [8, 10, 12, 16];
const depths: readonly SupplementaryFacts['depth'][] = [
  null,
  ...bits.map((value) => ({ kind: 'single', bits: value }) as const),
  ...bits.flatMap((baseBits) =>
    bits.map((mapBits) => ({ kind: 'gain-map', baseBits, mapBits }) as const)
  ),
];

export function* sourceClasses(): Generator<[SourceFacts, SupplementaryFacts]> {
  for (const mimeType of mimeTypes)
    for (const animation of animations)
      for (const range of ranges)
        for (const gamut of gamuts)
          for (const depth of depths)
            for (const alpha of alphas)
              yield [
                {
                  model: 'any',
                  mimeType,
                  width: 1,
                  height: 1,
                  byteLength: 1,
                  digest: '',
                  ...(animation ? { animation } : {}),
                },
                { range, gamut, depth, alpha },
              ];
}

const stillVariations: readonly Partial<SourceFacts>[] = [
  {},
  { orientation: 6 },
  { hasAlpha: false },
];
/** Delays only WebP keeps, only GIF keeps, and only WebP is long enough for. */
const animatedVariations: readonly Partial<SourceFacts>[] = [
  ...stillVariations,
  { animation: timed(15) },
  { animation: timed(10) },
  { animation: timed(700000) },
];

/** Every class again with each other fact that can decide which outputs a Source has. A
 * capability test fails when qualification reads a fact that is not varied here. */
export function* qualifiedFacts(): Generator<[SourceFacts, SupplementaryFacts]> {
  for (const [facts, supplementary] of sourceClasses())
    for (const variation of facts.animation ? animatedVariations : stillVariations)
      yield [{ ...facts, ...variation }, supplementary];
}
