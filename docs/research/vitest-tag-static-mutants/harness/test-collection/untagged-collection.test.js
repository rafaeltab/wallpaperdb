// Untagged suite whose describe body (collection-time code) depends on SEPARATOR.
// With SEPARATOR mutated to 0, `new Array(-2)` throws while Vitest collects the file,
// even though the tag filter skips every test in it.
import { describe, expect, it } from 'vitest';
import { SEPARATOR } from '../src/limits.js';

describe('untagged-collection', () => {
  const padding = new Array(SEPARATOR - 2);
  it('untagged-collection: padding is empty', () => {
    expect(padding).toHaveLength(0);
  });
});
