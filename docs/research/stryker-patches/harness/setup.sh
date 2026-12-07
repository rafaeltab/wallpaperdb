#!/usr/bin/env bash
# Installs three Stryker variants next to this script (outside the pnpm workspace):
#   p100  = Stryker 10.0.0 + the repository's two patches (identical to the pnpm-patched copies)
#   u100  = Stryker 10.0.0, unpatched
#   u1011 = Stryker 10.1.1, unpatched
#   i1011 = Stryker 10.1.1 + only the instrumenter patch (its hunk applies unchanged to 10.1.1)
# Every variant shares the repository's single Vitest 5.0.2, esbuild and TypeScript installs (symlinked), so
# only the Stryker packages differ. Run `make install` at the repository root first.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
repo="${REPO:-$(git -C "$here" rev-parse --show-toplevel)}"
vitest="$(readlink -f "$repo/apps/user/node_modules/vitest")"
esbuild="$(readlink -f "$repo/apps/user/node_modules/esbuild")"
typescript="$(readlink -f "$repo/apps/user/node_modules/typescript")"
for spec in p100:10.0.0 u100:10.0.0 u1011:10.1.1 i1011:10.1.1; do
  name="${spec%%:*}"; version="${spec##*:}"; dir="$here/variants/$name"
  rm -rf "$dir"; mkdir -p "$dir"
  cat > "$dir/package.json" <<JSON
{"name":"$name","private":true,"type":"module","dependencies":{"@stryker-mutator/api":"$version","@stryker-mutator/core":"$version","@stryker-mutator/vitest-runner":"$version"}}
JSON
  (cd "$dir" && npm install --legacy-peer-deps --no-audit --no-fund --silent)
  ln -sfn "$vitest" "$dir/node_modules/vitest"
  ln -sfn "$esbuild" "$dir/node_modules/esbuild"
  ln -sfn "$typescript" "$dir/node_modules/typescript" # core's tsconfig preprocessor
done
patch -s -p1 -d "$here/variants/p100/node_modules/@stryker-mutator/instrumenter" < "$repo/patches/stryker-instrumenter-10.0.0.patch"
patch -s -p1 --no-backup-if-mismatch -d "$here/variants/p100/node_modules/@stryker-mutator/vitest-runner" < "$repo/patches/stryker-vitest-10.0.0.patch"
patch -s -p1 -d "$here/variants/i1011/node_modules/@stryker-mutator/instrumenter" < "$repo/patches/stryker-instrumenter-10.0.0.patch"
echo "variants ready in $here/variants"
