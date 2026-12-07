// Reduces a Stryker JSON report to tests and per-mutant verdicts with killing/covering test names.
import path from 'node:path';

export function summarize(report) {
  const testNames = new Map();
  const tests = [];
  for (const [file, { tests: list }] of Object.entries(report.testFiles ?? {})) {
    for (const t of list) {
      testNames.set(t.id, t.name);
      tests.push({ id: t.id, name: t.name, file: path.basename(file) });
    }
  }
  const mutants = [];
  for (const [file, { mutants: list }] of Object.entries(report.files)) {
    for (const m of list) {
      mutants.push({
        file: path.basename(file),
        at: `${m.location.start.line}:${m.location.start.column}`,
        mutant: `${m.mutatorName}: ${m.replacement}`,
        id: m.id,
        static: m.static ?? false,
        status: m.status,
        statusReason: m.statusReason?.split('\n')[0].slice(0, 160),
        testsCompleted: m.testsCompleted,
        killedBy: (m.killedBy ?? []).map((id) => testNames.get(id) ?? id),
        coveredBy: (m.coveredBy ?? []).map((id) => testNames.get(id) ?? id),
      });
    }
  }
  mutants.sort((a, b) => (a.file + a.at.padStart(6)).localeCompare(b.file + b.at.padStart(6)) || a.mutant.localeCompare(b.mutant));
  return { tests, mutants };
}
