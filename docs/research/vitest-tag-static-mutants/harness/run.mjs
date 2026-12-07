// Runs Stryker once per tag-filter configuration and prints, per mutant, its verdict
// and the tests that killed it. Usage: node run.mjs [scenario ...]
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';

const base = {
  mutate: ['src/limits.js'],
  testRunner: 'vitest',
  plugins: ['@stryker-mutator/vitest-runner'],
  coverageAnalysis: 'perTest',
  disableBail: true, // report every killing test, not just the first
  concurrency: 1,
  incremental: false,
  reporters: ['json'],
  ignorePatterns: ['.runs', 'reports'],
};

export const scenarios = {
  'baseline-no-filter': { vitest: { configFile: 'vitest.config.js' } },
  'control-stryker-testFiles': {
    vitest: { configFile: 'vitest.config.js' },
    testFiles: ['test/capability-suite.test.js'],
  },
  'control-vitest-include': { vitest: { configFile: 'configs/include-only.config.js' } },
  'root-config-tagsFilter': { vitest: { configFile: 'configs/root-tags-filter.config.js' } },
  'project-config-tagsFilter': { vitest: { configFile: 'configs/project-tags-filter.config.js' } },
  'root-tagsFilter-with-projects': { vitest: { configFile: 'configs/root-filter-with-projects.config.js' } },
  'plugin-configureVitest-tagsFilter': { vitest: { configFile: 'configs/plugin-tags-filter.config.js' } },
  'stryker-vitest-option-tagsFilter': {
    vitest: { configFile: 'vitest.config.js', tagsFilter: ['scope/capability'] },
  },
  'root-config-tagsFilter+testFiles': {
    vitest: { configFile: 'configs/root-tags-filter.config.js' },
    testFiles: ['test/capability-suite.test.js', 'test/mixed.test.js'],
  },
  'root-config-tagsFilter+ignoreStatic': {
    vitest: { configFile: 'configs/root-tags-filter.config.js' },
    ignoreStatic: true,
  },
  'root-config-tagsFilter+untagged-collection-code': {
    vitest: { configFile: 'configs/root-tags-filter-collection.config.js' },
  },
};

const wanted = process.argv.slice(2);
const names = wanted.length ? wanted : Object.keys(scenarios);
mkdirSync('.runs', { recursive: true });
const summary = {};

for (const name of names) {
  const config = {
    ...base,
    ...scenarios[name],
    tempDirName: `.runs/tmp-${name}`,
    jsonReporter: { fileName: `reports/${name}.json` },
  };
  const confPath = `.runs/${name}.conf.json`;
  writeFileSync(confPath, JSON.stringify(config, null, 2));
  let log = '';
  try {
    log = execFileSync('node', ['node_modules/@stryker-mutator/core/bin/stryker.js', 'run', confPath], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (error) {
    log = `${error.stdout}\n${error.stderr}`;
  }
  log = log.replace(/\x1b\[[0-9;]*m/g, '');
  writeFileSync(`.runs/${name}.log`, log);
  let report;
  try {
    report = JSON.parse(readFileSync(`reports/${name}.json`, 'utf8'));
  } catch {
    summary[name] = { error: log.split('\n').filter((l) => /ERROR/.test(l)).slice(0, 5) };
    console.log(`\n## ${name}: no report`, summary[name]);
    continue;
  }
  const testNames = new Map();
  for (const file of Object.values(report.testFiles ?? {})) {
    for (const t of file.tests) testNames.set(t.id, t.name);
  }
  const rows = [];
  for (const file of Object.values(report.files)) {
    for (const m of file.mutants) {
      rows.push({
        line: m.location.start.line,
        mutant: `${m.mutatorName}: ${m.replacement}`,
        static: m.static ?? false,
        status: m.status,
        killedBy: (m.killedBy ?? []).map((id) => testNames.get(id) ?? id),
        coveredBy: (m.coveredBy ?? []).map((id) => testNames.get(id) ?? id),
      });
    }
  }
  rows.sort((a, b) => a.line - b.line);
  summary[name] = {
    warnings: log.split('\n').filter((l) => /WARN|ERROR/.test(l)).map((l) => l.replace(/^.*?(WARN|ERROR)/, '$1')),
    mutants: rows,
  };
  console.log(`\n## ${name}`);
  for (const w of summary[name].warnings) console.log(`  ${w}`);
  for (const r of rows) {
    console.log(
      `  L${r.line} ${r.static ? 'static ' : 'runtime'} ${r.mutant.padEnd(40)} ${r.status.padEnd(9)} killedBy=[${r.killedBy.join(' | ')}]`,
    );
  }
}

const out = wanted.length ? `.runs/results-partial.json` : 'results.json';
writeFileSync(out, `${JSON.stringify(summary, null, 2)}\n`);
