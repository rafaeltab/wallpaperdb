// Split esbuild build for apps/user (ADR 0016), run with the app directory as cwd.
//   node build.mjs test  - before Stryker: compile test/**/*.ts to dist/compiled/test and copy fixtures.
//                          Stand-in for #1006: tags the Profiles capability suite with scope/capability.
//   node build.mjs src   - Stryker's buildCommand: compile the instrumented src/**/*.ts in the sandbox.
import { cpSync, globSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';

const { build } = createRequire(path.resolve('package.json'))('esbuild');
const part = process.argv[2];
const tagCapabilitySuite = {
  name: 'tag-capability-suite',
  setup(b) {
    b.onLoad({ filter: /profile-capability\.unit\.test\.ts$/ }, (args) => ({
      loader: 'ts',
      contents: readFileSync(args.path, 'utf8').replace(
        "describe('Profiles capability', () => {",
        "describe('Profiles capability', { tags: ['scope/capability'] }, () => {",
      ),
    }));
  },
};
await build({
  entryPoints: globSync(`${part}/**/*.ts`),
  outbase: '.',
  outdir: 'dist/compiled',
  bundle: false,
  format: 'esm',
  platform: 'node',
  target: 'node22',
  logLevel: 'warning',
  plugins: part === 'test' ? [tagCapabilitySuite] : [],
});
if (part === 'test') cpSync('test/fixtures', 'dist/compiled/test/fixtures', { recursive: true });
