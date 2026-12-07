// Microbenchmark of Stryker's per-test coverage counter (copied from the instrumenter's
// stryCov_9fa48 helper): numeric-looking mutant IDs ("9000") vs the patch's opaque IDs ("m9000").
// Each "test" gets a fresh counter object, and a hot function covers the same 20 mutants per call.
// Usage: node bench/coverage-counters.mjs
const cov = { static: {}, perTest: {} };
const ns = { currentTestId: undefined };
function cover() {
  let c = cov.static;
  if (ns.currentTestId) c = cov.perTest[ns.currentTestId] = cov.perTest[ns.currentTestId] || {};
  const a = arguments;
  for (let i = 0; i < a.length; i++) c[a[i]] = (c[a[i]] || 0) + 1;
}

function run(label, ids) {
  const hot = () => cover(...ids);
  const tests = 200;
  const callsPerTest = 20_000;
  // warm-up
  for (let t = 0; t < 20; t++) { ns.currentTestId = `warm${label}${t}`; for (let i = 0; i < callsPerTest; i++) hot(); }
  const start = process.hrtime.bigint();
  for (let t = 0; t < tests; t++) {
    ns.currentTestId = `${label}#${t}`;
    for (let i = 0; i < callsPerTest; i++) hot();
  }
  const ms = Number(process.hrtime.bigint() - start) / 1e6;
  console.log(`${label.padEnd(28)} ${ms.toFixed(0).padStart(6)} ms  (${((ms * 1e6) / (tests * callsPerTest * ids.length)).toFixed(1)} ns per counter update)`);
  return ms;
}

const range = (from) => Array.from({ length: 20 }, (_, i) => from + i);
const results = {};
for (const base of [0, 1000, 9000]) {
  results[`numeric from ${base}`] = run(`numeric from ${base}`, range(base).map(String));
  results[`prefixed m${base}`] = run(`prefixed from m${base}`, range(base).map((n) => `m${n}`));
}
console.log(JSON.stringify({ node: process.version, results }));
