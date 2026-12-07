// A second file asserting the static constant, so module caching across files matters.
// It also imports SEPARATOR without asserting it, so the collection scenario's static mutant is
// reached by a capability test file but asserted only outside the capability selection.
import { describe, expect, it } from 'vitest';
import { MAX_TAGS } from '../src/limits.js';
import { SEPARATOR } from '../src/separator.js';

describe('limits again', { tags: ['scope/capability'] }, () => {
  it('still allows three tags', () => {
    expect(MAX_TAGS).toBe(3);
    expect(typeof SEPARATOR).toBe('number');
  });
});
