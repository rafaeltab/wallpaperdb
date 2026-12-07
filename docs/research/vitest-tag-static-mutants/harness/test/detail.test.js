// Untagged file: none of its tests may kill a mutant under a capability filter.
import { expect, it } from 'vitest';
import { MAX_TAGS, SEPARATOR, canAddTag, joinWidth } from '../src/limits.js';

it('untagged-detail: constants', () => {
  expect(MAX_TAGS).toBe(3);
  expect(SEPARATOR).toBe(2);
});
it('untagged-detail: functions', () => {
  expect(canAddTag(2)).toBe(true);
  expect(canAddTag(3)).toBe(false);
  expect(joinWidth(4)).toBe(8);
});
