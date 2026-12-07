// Adds an untagged file whose describe body depends on a static mutant.
import { defineConfig } from 'vitest/config';
import { config } from './base.mjs';
export default defineConfig(
  config({ include: ['dist/compiled/test/**/*.test.js', 'dist/compiled/test-collection/**/*.test.js'] }),
);
