// Prints, per scenario and run, each mutant's status / killing-test count / covering-test count per variant.
// Usage: node compare.mjs [micro|real] [variant ...]
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';

const here = path.dirname(new URL(import.meta.url).pathname);
const kind = process.argv[2] ?? 'micro';
const variants = process.argv.slice(3).length ? process.argv.slice(3) : ['p100', 'u100', 'u1011'];
const data = Object.fromEntries(
  variants
    .filter((v) => existsSync(path.join(here, 'results', `${kind}-${v}.json`)))
    .map((v) => [v, JSON.parse(readFileSync(path.join(here, 'results', `${kind}-${v}.json`), 'utf8'))]),
);
const scenarios = [...new Set(Object.values(data).flatMap((d) => Object.keys(d)))];
const norm = (names) => names.map((n) => n.replaceAll(" > ", " ")).toSorted();
const canon = (m) => JSON.stringify([m.status, norm(m.killedBy), norm(m.coveredBy)]);
const cell = (m) => (m ? `${m.status}${m.status === 'Killed' ? `(${m.killedBy.length})` : ''}/c${m.coveredBy.length}` : '-');
for (const scenario of scenarios) {
  const runs = Math.max(...Object.values(data).map((d) => d[scenario]?.runs.length ?? 0));
  for (let r = 0; r < runs; r++) {
    console.log(`\n### ${scenario} run ${r + 1}`);
    const byKey = new Map();
    for (const [v, d] of Object.entries(data)) {
      const run = d[scenario]?.runs[r];
      console.log(`  ${v}: exit ${run?.exitCode} ${run?.seconds}s ${(run?.notable ?? []).filter((l) => /reused|crash|ERROR/i.test(l)).join(' / ').slice(0, 200)}`);
      // The same location and replacement can occur more than once; compare those as a multiset.
      const groups = new Map();
      for (const m of run?.mutants ?? []) {
        const key = `${m.file}:${m.at} ${m.static ? 'S' : 'R'} ${m.mutant}`;
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key).push(m);
      }
      for (const [key, list] of groups) {
        list.sort((a, b) => canon(a).localeCompare(canon(b)));
        list.forEach((m, i) => {
          const k = i ? `${key} #${i + 1}` : key;
          if (!byKey.has(k)) byKey.set(k, {});
          byKey.get(k)[v] = m;
        });
      }
    }
    const counts = {};
    let differing = 0;
    for (const [key, row] of byKey) {
      const cells = variants.map((v) => cell(row[v]));
      const same = variants.every((v) => row[v] && JSON.stringify([row[v].status, norm(row[v].killedBy), norm(row[v].coveredBy)]) === JSON.stringify([row[variants[0]]?.status, norm(row[variants[0]]?.killedBy ?? []), norm(row[variants[0]]?.coveredBy ?? [])]));
      for (const v of variants) if (row[v]) (counts[v] ??= {})[row[v].status] = ((counts[v] ??= {})[row[v].status] ?? 0) + 1;
      if (!same) differing++;
      if (byKey.size <= 40 || !same) console.log(`  ${same ? ' ' : '*'} ${key.slice(0, 60).padEnd(60)} ${cells.map((c) => c.padEnd(16)).join(' ')}`);
    }
    console.log(`  totals: ${JSON.stringify(counts)}; mutants differing from ${variants[0]} (status, or killing/covering test names ignoring the separator): ${differing}/${byKey.size}`);
  }
}
