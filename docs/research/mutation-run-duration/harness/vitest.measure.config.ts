// Measurement-only config, copied into apps/<service>/ by install-configs.sh.
// Reuses the service's existing mutation test selection, but runs it through
// Vite's module runner: Stryker's Vitest runner forces the threads pool, where
// the native config's `--import tsx` execArgv does not load TypeScript.
import base from './vitest.mutation.config.ts';

const config = base as { test: Record<string, any> };
config.test.execArgv = [];
config.test.experimental = { ...config.test.experimental, viteModuleRunner: true };
export default config;
