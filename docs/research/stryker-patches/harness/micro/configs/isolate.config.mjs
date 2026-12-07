// Plain-configuration replacement for the patch's forced isolation.
import { defineConfig } from 'vitest/config';
import { config } from './base.mjs';
export default defineConfig(config({ isolate: true }));
