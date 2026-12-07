// Untagged: SEPARATOR is asserted only outside the capability selection.
import { expect, it } from 'vitest';
import { SEPARATOR } from '../src/separator.js';

it('untagged: separator is two', () => {
  expect(SEPARATOR).toBe(2);
});
