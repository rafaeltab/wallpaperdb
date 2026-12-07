// One test-level tagged test and one untagged test in the same file.
import { expect, it } from 'vitest';
import { MAX_TAGS, SEPARATOR, joinWidth } from '../src/limits.js';

it('test-tagged: max tags is three', { tags: ['scope/capability'] }, () => {
  expect(MAX_TAGS).toBe(3);
});
it('untagged-in-mixed: separator and join width', () => {
  expect(SEPARATOR).toBe(2);
  expect(joinWidth(3)).toBe(6);
});
