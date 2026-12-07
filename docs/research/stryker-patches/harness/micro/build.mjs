// Split esbuild build (ADR 0016): `node build.mjs test` compiles tests before Stryker starts;
// `node build.mjs src` is Stryker's buildCommand and compiles the (instrumented) source in the sandbox.
// Unbundled, so compiled tests import ../src/*.js from dist/compiled/src.
import { build } from 'esbuild';
import { globSync } from 'node:fs';

const part = process.argv[2];
const dirs = part === 'test' ? ['test', 'test-collection'] : ['src'];
await build({
  entryPoints: dirs.flatMap((dir) => globSync(`${dir}/**/*.ts`)),
  outbase: '.',
  outdir: 'dist/compiled',
  bundle: false,
  format: 'esm',
  platform: 'node',
  target: 'node22',
  logLevel: 'warning',
});
