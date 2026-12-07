// Like gateway's and color-extractor's ordinary configs: isolate: false.
import { defineConfig } from 'vitest/config';
import { config } from './base.mjs';
export default defineConfig(config({ isolate: false }));
