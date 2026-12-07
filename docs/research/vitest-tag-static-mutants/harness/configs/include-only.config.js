// Control: select the capability file with Vitest `include` (no tags).
import { defineConfig } from 'vitest/config';
import { tags } from '../vitest.config.js';

export default defineConfig({
  test: { include: ['test/capability-suite.test.js'], tags },
});
