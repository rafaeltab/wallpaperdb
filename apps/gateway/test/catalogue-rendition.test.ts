import { Effect } from 'effect';
import { describe, expect, it } from 'vitest';
import type { RenditionFilter } from '../src/capabilities/catalogue/index.js';
import { setup } from './helpers/catalogue.js';
import { capabilityTests } from './helpers/tags.js';

type CoverageFilter = NonNullable<RenditionFilter['coverage']>;

describe('Catalogue Rendition filter', capabilityTests, () => {
  async function search(coverage: CoverageFilter) {
    const { read, catalogue } = await setup();
    const outcome = await Effect.runPromise(
      catalogue.search({ rendition: { format: 'avif', coverage } })
    );
    return { outcome, selections: read.selections };
  }

  it.each<[string, CoverageFilter, object]>([
    [
      'a landscape shape',
      { aspectRatio: { width: 16, height: 9 } },
      { aspectRatio: { from: 4800 / 2835, to: 5040 / 2700 } },
    ],
    [
      'a portrait shape with a minimum size',
      { minWidth: 1080, minHeight: 2400, aspectRatio: { width: 1080, height: 2400 } },
      { minWidth: 1080, minHeight: 2400, aspectRatio: { from: 900 / 2100, to: 945 / 2000 } },
    ],
    ['only a minimum width', { minWidth: 1 }, { minWidth: 1 }],
    ['nothing', {}, {}],
  ])('looks for %s with the other characteristics', async (_name, coverage, selected) => {
    const { outcome, selections } = await search(coverage);
    expect(outcome._tag).toBe('Found');
    expect(selections).toEqual([
      { size: 11, sortOrder: 'asc', rendition: { format: 'avif', coverage: selected } },
    ]);
  });

  it('looks for characteristics without a size', async () => {
    const { read, catalogue } = await setup();
    await Effect.runPromise(catalogue.search({ rendition: { format: 'avif' } }));
    expect(read.selections).toEqual([
      { size: 11, sortOrder: 'asc', rendition: { format: 'avif' } },
    ]);
  });

  const minimum = 'Minimum width and height must be positive integers';
  const ratio = 'An aspect ratio requires a positive integer width and a positive integer height';
  it.each<[CoverageFilter, string]>([
    [{ minWidth: 0 }, minimum],
    [{ minHeight: 0 }, minimum],
    [{ minHeight: 1080.5 }, minimum],
    [{ aspectRatio: { width: 0, height: 9 } }, ratio],
    [{ aspectRatio: { width: 16, height: 0 } }, ratio],
    [{ aspectRatio: { width: 1.6, height: 1 } }, ratio],
  ])('rejects %j without searching', async (coverage, reason) => {
    const { outcome, selections } = await search(coverage);
    expect(outcome).toEqual({ _tag: 'InvalidSearch', reason });
    expect(selections).toEqual([]);
  });
});
