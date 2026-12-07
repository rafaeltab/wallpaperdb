// Untagged file whose collection-time code throws when SEPARATOR is mutated to 0.
import { describe, expect, it } from 'vitest';
import { SEPARATOR } from '../src/separator.js';

describe('untagged-collection', () => {
  const padding = new Array(SEPARATOR - 2);
  it('padding is empty', () => {
    expect(padding).toHaveLength(0);
  });
});
