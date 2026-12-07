import { expect, it, vi } from 'vitest';
import { functionalDetailTests } from './helpers/tags';

it('runs unmarked tests without browser globals or DOM setup', functionalDetailTests, () => {
  for (const name of [
    'window',
    'document',
    'DataTransfer',
    'ResizeObserver',
    'IntersectionObserver',
    'caches',
  ]) {
    expect(name in globalThis, `${name} must not be supplied to Node tests`).toBe(false);
  }

  // biome-ignore lint/plugin/validExpect: The outer assertion checks the public matcher object's available methods.
  expect('toHaveAccessibleName' in expect(null)).toBe(false);
  expect(vi.isMockFunction(URL.createObjectURL)).toBe(false);
});
