import { expect, it } from 'vitest';
import { createItemDependencyLinkRouter } from '../src/canvas/item-dependency-links.js';
import { itemDependencyLinkGoldens as goldens } from './fixtures/canvas/item-dependency-link-goldens.js';

it.each(goldens)(
  'reuses exactly the validated links in a repeated $name scene',
  ({ input, links }) => {
    const route = createItemDependencyLinkRouter();
    const first = [...route(input)];
    const repeat = [...route(structuredClone(input))];
    expect(first).toEqual(links);
    expect(repeat).toEqual(links);
    repeat.forEach((link, index) => {
      expect(link).toBe(first[index]);
    });
  },
  30000
);
