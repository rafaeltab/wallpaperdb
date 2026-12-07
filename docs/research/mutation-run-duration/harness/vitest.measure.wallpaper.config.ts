// Measurement-only config for Wallpaper, which has no mutation config on main:
// mirrors Tags' selection (non-integration tests from source) via Vite's runner.
import { defineNativeConfig } from '@wallpaperdb/vitest-config';

const config = defineNativeConfig(
  {
    test: {
      name: 'wallpaper',
      globals: true,
      environment: 'node',
      include: ['test/**/*.test.ts'],
      exclude: ['test/**/*.integration.test.ts'],
      testTimeout: 30000,
      hookTimeout: 60000,
    },
  },
  { source: true }
) as { test: Record<string, any> };
config.test.execArgv = [];
config.test.experimental = { ...config.test.experimental, viteModuleRunner: true };
export default config;
