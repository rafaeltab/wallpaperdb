// Runs the User Profile capability slice against one Stryker variant, twice with incremental mode
// (cold, then warm on unchanged input), and writes results/real-<variant>.json.
// Usage: node run-real.mjs <p100|u100|u1011> [--prepare] [--runs N] [--seed <variant>]
//   --prepare  compile the tests (once, before running variants in parallel)
//   --seed v   start from variant v's incremental file instead of a cold run
import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const here = path.dirname(new URL(import.meta.url).pathname);
const harness = path.dirname(here);
const repo = execFileSync('git', ['rev-parse', '--show-toplevel'], { cwd: process.env.REPO ?? here, encoding: 'utf8' }).trim();
const app = path.join(repo, 'apps/user');
const args = process.argv.slice(2);
const variant = args[0];
const flag = (name) => args.includes(name);
const option = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
const runs = Number(option('--runs') ?? 2);
const seed = option('--seed');

copyFileSync(path.join(here, 'vitest.stryker-patches.config.ts'), path.join(app, 'vitest.stryker-patches.config.ts'));
if (flag('--prepare')) {
  rmSync(path.join(app, 'dist/compiled'), { recursive: true, force: true });
  execFileSync('node', [path.join(here, 'build.mjs'), 'test'], { cwd: app, stdio: 'inherit' });
}
if (!variant || variant === '--prepare') process.exit(0);

const variantDir = path.join(harness, 'variants', variant);
const label = seed ? `${variant}-seeded-${seed}` : variant;
const incrementalFile = `reports/stryker-patches/${label}.incremental.json`;
const config = {
  testRunner: 'vitest',
  plugins: [path.join(variantDir, 'node_modules/@stryker-mutator/vitest-runner/dist/src/index.js')],
  mutate: ['src/capabilities/profile/**/*.ts'],
  coverageAnalysis: 'perTest',
  disableBail: true,
  concurrency: 4,
  timeoutMS: 10000,
  buildCommand: `node ${path.join(here, 'build.mjs')} src`,
  vitest: { configFile: 'vitest.stryker-patches.config.ts', related: false },
  incremental: true,
  incrementalFile,
  tempDirName: `.stryker-tmp-${label}`,
  cleanTempDir: true,
  reporters: ['json'],
  jsonReporter: { fileName: `reports/stryker-patches/${label}.json` },
  ignorePatterns: ['reports/stryker-patches', 'coverage', '.stryker-tmp-*'],
};
mkdirSync(path.join(app, 'reports/stryker-patches'), { recursive: true });
rmSync(path.join(app, incrementalFile), { force: true });
if (seed) copyFileSync(path.join(app, `reports/stryker-patches/${seed}.incremental.json`), path.join(app, incrementalFile));
const configFile = path.join(app, `reports/stryker-patches/${label}.config.json`);
writeFileSync(configFile, JSON.stringify(config, null, 2));

const { summarize } = await import(path.join(harness, 'summarize.mjs'));
const resultsFile = path.join(harness, 'results', `real-${label}.json`);
const result = { slice: { runs: [] } };
for (let run = 1; run <= runs; run++) {
  const started = Date.now();
  let log;
  let exitCode = 0;
  try {
    log = execFileSync('node', [path.join(variantDir, 'node_modules/@stryker-mutator/core/bin/stryker.js'), 'run', configFile], {
      cwd: app, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 1 << 28,
    });
  } catch (error) {
    exitCode = error.status;
    log = `${error.stdout}\n${error.stderr}`;
  }
  const seconds = (Date.now() - started) / 1000;
  log = log.replace(/\x1b\[[0-9;]*m/g, '');
  writeFileSync(path.join(app, `reports/stryker-patches/${label}-run${run}.log`), log);
  const notable = log.split('\n').filter((l) => /WARN|ERROR|reused|crashed|Initial test run succeeded|Done in/i.test(l)).map((l) => l.slice(0, 300));
  const reportPath = path.join(app, config.jsonReporter.fileName);
  const entry = { run, exitCode, seconds, notable };
  if (existsSync(reportPath)) Object.assign(entry, summarize(JSON.parse(readFileSync(reportPath, 'utf8'))));
  result.slice.runs.push(entry);
  console.log(`## ${label} run ${run}: exit ${exitCode}, ${seconds}s`);
  for (const l of notable) console.log(`  ${l}`);
}
mkdirSync(path.dirname(resultsFile), { recursive: true });
writeFileSync(resultsFile, `${JSON.stringify(result, null, 2)}\n`);
