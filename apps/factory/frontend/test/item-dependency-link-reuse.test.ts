import { expect, it } from 'vitest';
import { createItemDependencyLinkRouter } from '../src/canvas/item-dependency-links.js';
import { itemDependencyLinkGoldens as goldens } from './fixtures/canvas/item-dependency-link-goldens.js';
import { functionalDetailTests } from '../../test/helpers/tags.js';

it.each(goldens)(
  'reuses exactly the validated links in a repeated $name scene',
  { ...functionalDetailTests, timeout: 30000 },
  ({ input, links }) => {
    const route = createItemDependencyLinkRouter();
    const first = [...route(input)];
    const repeat = [...route(structuredClone(input))];
    expect(first).toEqual(links);
    expect(repeat).toEqual(links);
    repeat.forEach((link, index) => {
      expect(link).toBe(first[index]);
    });
  }
);
