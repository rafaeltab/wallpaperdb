import { describe, expect, it } from 'vitest';
import { MAX_TAGS, canAddTag, isFull, remaining } from '../src/limits.js';

describe('limits', { tags: ['scope/capability'] }, () => {
  it('allows three tags', () => {
    expect(MAX_TAGS).toBe(3);
  });
  describe('adding', () => {
    it('rejects a fourth tag', () => {
      expect(canAddTag(2)).toBe(true);
      expect(canAddTag(3)).toBe(false);
    });
  });
  it('counts remaining tags', () => {
    expect(remaining(1)).toBe(2);
  });
});

it('top-level: full at three', { tags: ['scope/capability'] }, () => {
  expect(isFull(2)).toBe(false);
  expect(isFull(3)).toBe(true);
});

it('untagged: never selected', () => {
  expect(remaining(0)).toBe(3);
});
