// Suite-level tag: tests inherit `scope/capability` from the describe block.
import { describe, expect, it } from 'vitest';
import { MAX_TAGS, canAddTag } from '../src/limits.js';

describe('capability (suite tag)', { tags: ['scope/capability'] }, () => {
  it('suite-tagged: allows three tags', () => {
    expect(MAX_TAGS).toBe(3);
  });
  it('suite-tagged: rejects a fourth tag', () => {
    expect(canAddTag(2)).toBe(true);
    expect(canAddTag(3)).toBe(false);
  });
});
