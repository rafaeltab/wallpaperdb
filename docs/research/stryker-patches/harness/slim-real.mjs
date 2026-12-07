// Writes results/real-summary.json: per variant and run, the status counts, incremental reuse and
// the first test name. Per-mutant differences are in results/real-compare.txt. The full per-variant reports
// (results/real-<variant>.json, several MB each, with test names) are not committed.
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const dir = path.join(path.dirname(new URL(import.meta.url).pathname), 'results');
const summary = {};
for (const file of readdirSync(dir).filter((f) => /^real-.*\.json$/.test(f) && f !== 'real-summary.json')) {
  const label = file.slice(5, -5);
  summary[label] = JSON.parse(readFileSync(path.join(dir, file), 'utf8')).slice.runs.map((run) => ({
    run: run.run,
    seconds: run.seconds,
    notable: run.notable.filter((l) => /reused|Initial test run/.test(l)).map((l) => l.trim().replace(/^\d\d:\d\d:\d\d \(\d+\) /, '')),
    counts: run.mutants.reduce((acc, m) => ({ ...acc, [m.status]: (acc[m.status] ?? 0) + 1 }), {}),
    sampleTestName: run.tests[0]?.name,
  }));
}
writeFileSync(path.join(dir, 'real-summary.json'), `${JSON.stringify(summary, null, 1)}\n`);
