// Top-level test, so the test-name separator does not affect this scenario.
import { expect, it } from 'vitest';
import { schedule } from '../src/noisy.js';

it('noisy: schedules nothing when not failing', { tags: ['scope/capability'] }, async () => {
  expect(schedule(false)).toBe(1);
  await new Promise((resolve) => setTimeout(resolve, 20));
});
