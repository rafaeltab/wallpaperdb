import { mutationVitestConfig } from '@wallpaperdb/mutation-testing/vitest';
import { defineNativeConfig } from '@wallpaperdb/vitest-config';
import { configuration } from './vitest.config.ts';

export default defineNativeConfig(mutationVitestConfig(configuration));
