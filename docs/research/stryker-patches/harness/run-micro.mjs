// Runs every micro scenario against one Stryker variant and writes results/micro-<variant>.json.
// Usage: node run-micro.mjs <p100|u100|u1011> [scenario ...]
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { summarize } from './summarize.mjs';

const here = path.dirname(new URL(import.meta.url).pathname);
const variant = process.argv[2];
const variantDir = path.join(here, 'variants', variant);
const stryker = path.join(variantDir, 'node_modules/@stryker-mutator/core/bin/stryker.js');

const base = {
  testRunner: 'vitest',
  plugins: ['@stryker-mutator/vitest-runner'],
  coverageAnalysis: 'perTest',
  disableBail: true, // killedBy lists every failing test
  concurrency: 1,
  incremental: false,
  timeoutMS: 5000,
  buildCommand: 'node build.mjs src',
  reporters: ['json'],
  cleanTempDir: true,
};
const vitest = (configFile) => ({ vitest: { configFile, related: false } });

export const scenarios = {
  // Nested describe names, static and runtime mutants, a module that throws on import, mixed coverage.
  capability: {
    mutate: ['src/limits.ts', 'src/format.ts', 'src/uncovered.ts'],
    ...vitest('configs/capability.config.mjs'),
  },
  // No selected test reaches any mutated file.
  'only-uncovered': { mutate: ['src/uncovered.ts'], ...vitest('configs/capability.config.mjs') },
  // A mutant leaves an unhandled error behind without failing a test.
  noisy: { mutate: ['src/noisy.ts'], ...vitest('configs/capability.config.mjs') },
  // Vitest isolation turned off in the config Stryker loads.
  'no-isolate': { mutate: ['src/limits.ts'], ...vitest('configs/no-isolate.config.mjs') },
  'isolate-config': { mutate: ['src/limits.ts'], ...vitest('configs/isolate.config.mjs') },
  // Untagged file with collection-time code depending on a static mutant.
  collection: { mutate: ['src/separator.ts'], ...vitest('configs/collection.config.mjs') },
  // Two incremental runs over unchanged input.
  incremental: {
    mutate: ['src/limits.ts', 'src/format.ts'],
    ...vitest('configs/capability.config.mjs'),
    incremental: true,
    runs: 2,
  },
  // One warm run seeded with the patched variant's incremental report (run `incremental` on p100 first).
  'incremental-from-p100': {
    mutate: ['src/limits.ts', 'src/format.ts'],
    ...vitest('configs/capability.config.mjs'),
    incremental: true,
    seed: 'p100',
  },
  // One warm run seeded with u1011's own report after renaming every mutant ID n to m<n>
  // (what the instrumenter patch does). Shows whether mutant IDs take part in incremental matching.
  'incremental-renamed-ids': {
    mutate: ['src/limits.ts', 'src/format.ts'],
    ...vitest('configs/capability.config.mjs'),
    incremental: true,
    seed: 'u1011',
    renameIds: true,
  },
};

const wanted = process.argv.slice(3);
const names = wanted.length ? wanted : Object.keys(scenarios);
const resultsFile = path.join(here, 'results', `micro-${variant}.json`);
mkdirSync(path.dirname(resultsFile), { recursive: true });
const results = existsSync(resultsFile) ? JSON.parse(readFileSync(resultsFile, 'utf8')) : {};

for (const name of names) {
  const { runs = 1, seed, renameIds, ...scenario } = scenarios[name];
  const work = path.join(variantDir, 'work', name);
  rmSync(work, { recursive: true, force: true });
  cpSync(path.join(here, 'micro'), work, { recursive: true });
  execFileSync('node', ['build.mjs', 'test'], { cwd: work }); // tests compiled before Stryker reads its inputs
  if (seed) {
    mkdirSync(path.join(work, 'reports'), { recursive: true });
    const seeded = JSON.parse(readFileSync(path.join(here, 'variants', seed, 'work/incremental/reports/stryker-incremental.json'), 'utf8'));
    if (renameIds) for (const file of Object.values(seeded.files)) for (const m of file.mutants) m.id = `m${m.id}`;
    writeFileSync(path.join(work, 'reports/stryker-incremental.json'), JSON.stringify(seeded));
  }
  const config = { ...base, ...scenario, jsonReporter: { fileName: 'reports/mutation.json' } };
  writeFileSync(path.join(work, 'stryker.config.json'), JSON.stringify(config, null, 2));
  results[name] = { runs: [] };
  for (let run = 1; run <= runs; run++) {
    const started = Date.now();
    let log;
    let exitCode = 0;
    try {
      log = execFileSync('node', [stryker, 'run', 'stryker.config.json'], { cwd: work, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (error) {
      exitCode = error.status;
      log = `${error.stdout}\n${error.stderr}`;
    }
    const seconds = (Date.now() - started) / 1000;
    log = log.replace(/\x1b\[[0-9;]*m/g, '');
    writeFileSync(path.join(work, `stryker-run${run}.log`), log);
    const notable = log
      .split('\n')
      .filter((l) => /WARN|ERROR|Incremental|reused|crashed/i.test(l))
      .map((l) => l.replace(/^\d\d:\d\d:\d\d \(\d+\) /, '').slice(0, 300));
    const reportPath = path.join(work, 'reports/mutation.json');
    const entry = { run, exitCode, seconds, notable };
    if (existsSync(reportPath)) {
      Object.assign(entry, summarize(JSON.parse(readFileSync(reportPath, 'utf8'))));
      rmSync(reportPath);
    }
    results[name].runs.push(entry);
    console.log(`\n## ${variant} ${name} run ${run} (exit ${exitCode}, ${seconds}s)`);
    for (const l of notable) console.log(`  ${l}`);
    for (const m of entry.mutants ?? []) {
      console.log(
        `  ${m.file}:${m.at} ${m.static ? 'S' : 'R'} ${m.mutant.padEnd(34).slice(0, 34)} ${m.status.padEnd(12)} killedBy=[${m.killedBy.join(' | ')}] coveredBy=${m.coveredBy.length}${m.statusReason ? ` reason=${m.statusReason.slice(0, 90)}` : ''}`,
      );
    }
  }
}
writeFileSync(resultsFile, `${JSON.stringify(results, null, 2)}\n`);
