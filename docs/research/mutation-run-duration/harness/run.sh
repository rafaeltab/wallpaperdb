#!/usr/bin/env bash
# Measure one cold, non-incremental Stryker run of a service's capability code.
#
# usage: run.sh <service> <concurrency> <label> [cpuset]
#   OUT_ROOT  directory for results (default: ./mutation-measure-out)
#   DRY=true  instrument and dry-run only (mutant count + initial test run)
#
# Requires `make install && make build` and harness/install-configs.sh first.
set -u
here=$(cd "$(dirname "$0")" && pwd)
repo=$(cd "$here/../../../.." && pwd)
svc=$1; conc=$2; label=$3; cpus=${4:-}
out_root=${OUT_ROOT:-$repo/mutation-measure-out}
out=$out_root/$label
rm -rf "$out"; mkdir -p "$out"
sandbox=$(mktemp -d)
runner=$(cd "$repo/scripts" && node -p 'require.resolve("@stryker-mutator/vitest-runner")' 2>/dev/null \
  || echo "$repo/scripts/node_modules/@stryker-mutator/vitest-runner/dist/src/index.js")
cat > "$out/stryker.json" <<JSON
{
  "testRunner": "vitest",
  "plugins": ["$runner"],
  "vitest": { "configFile": "vitest.measure.config.ts", "related": false },
  "mutate": ["src/capabilities/**/*.{ts,mts}", "!src/**/*.test.ts", "!src/**/messages.ts", "!src/**/*.d.ts"],
  "coverageAnalysis": "perTest",
  "concurrency": $conc,
  "incremental": false,
  "tempDirName": "$sandbox",
  "ignorePatterns": ["/reports", "/coverage", "/dist", "/node_modules"],
  "reporters": ["json", "clear-text", "progress-append-only"],
  "jsonReporter": { "fileName": "$out/mutation.json" },
  "thresholds": { "high": 80, "low": 60, "break": null },
  "timeoutMS": 5000,
  "timeoutFactor": 1.5,
  "cleanTempDir": true,
  "dryRunOnly": ${DRY:-false}
}
JSON
cd "$repo/apps/$svc"
pin=(); [[ -n "$cpus" ]] && pin=(taskset -c "$cpus")
start=$(date +%s.%N)
"${pin[@]}" node "$repo/scripts/node_modules/@stryker-mutator/core/bin/stryker.js" run "$out/stryker.json" > "$out/log.txt" 2>&1
rc=$?
end=$(date +%s.%N)
printf '{"service":"%s","concurrency":%s,"cpus":"%s","nproc":%s,"rc":%s,"wall":%s}\n' \
  "$svc" "$conc" "$cpus" "$(nproc)" "$rc" "$(awk "BEGIN{print $end - $start}")" | tee "$out/timing.json"
rm -rf "$sandbox"
