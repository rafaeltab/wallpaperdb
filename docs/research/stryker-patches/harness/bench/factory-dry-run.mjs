// Times Stryker's initial (coverage) test run on Factory's capability code, which numbers ~10k
// mutants, with and without the instrumenter patch (variants u1011 and i1011), alternating.
// Usage: node bench/factory-dry-run.mjs [repetitions]   (run `make build PACKAGE=factory` first)
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const here = path.dirname(new URL(import.meta.url).pathname);
const harness = path.dirname(here);
const repo = execFileSync('git', ['rev-parse', '--show-toplevel'], { cwd: process.env.REPO ?? here, encoding: 'utf8' }).trim();
const app = path.join(repo, 'apps/factory');
const reps = Number(process.argv[2] ?? 3);

copyFileSync(path.join(here, 'vitest.stryker-patches.factory.config.ts'), path.join(app, 'vitest.stryker-patches.config.ts'));
rmSync(path.join(app, 'dist/compiled'), { recursive: true, force: true });
execFileSync('node', [path.join(harness, 'real/build.mjs'), 'test'], { cwd: app, stdio: 'inherit' });
mkdirSync(path.join(app, 'reports/stryker-patches'), { recursive: true });

const results = [];
for (let rep = 1; rep <= reps; rep++) {
  for (const variant of ['u1011', 'i1011']) {
    const variantDir = path.join(harness, 'variants', variant);
    const config = {
      testRunner: 'vitest',
      plugins: [path.join(variantDir, 'node_modules/@stryker-mutator/vitest-runner/dist/src/index.js')],
      mutate: ['src/capabilities/**/*.ts', '!src/capabilities/**/messages.ts'],
      coverageAnalysis: 'perTest',
      dryRunOnly: true,
      concurrency: 1,
      buildCommand: `node ${path.join(harness, 'real/build.mjs')} src`,
      vitest: { configFile: 'vitest.stryker-patches.config.ts', related: false },
      tempDirName: `.stryker-tmp-${variant}`,
      reporters: [],
      ignorePatterns: ['reports/stryker-patches', 'coverage', '.stryker-tmp-*', 'frontend'],
    };
    const configFile = path.join(app, `reports/stryker-patches/factory-${variant}.config.json`);
    writeFileSync(configFile, JSON.stringify(config, null, 2));
    const log = execFileSync('node', [path.join(variantDir, 'node_modules/@stryker-mutator/core/bin/stryker.js'), 'run', configFile], {
      cwd: app, encoding: 'utf8', maxBuffer: 1 << 28,
    }).replace(/\x1b\[[0-9;]*m/g, '');
    const mutants = Number(/Instrumented \d+ source file\(s\) with (\d+) mutant/.exec(log)?.[1]);
    const m = /Ran (\d+) tests in (\d+) seconds? \(net ([\d.]+) ms, overhead ([\d.]+) ms\)/.exec(log);
    const row = { rep, variant, mutants, tests: Number(m?.[1]), netMs: Math.round(Number(m?.[3])), overheadMs: Math.round(Number(m?.[4])) };
    results.push(row);
    console.log(JSON.stringify(row));
  }
}
writeFileSync(path.join(harness, 'results', 'factory-dry-run.json'), `${JSON.stringify(results, null, 2)}\n`);
