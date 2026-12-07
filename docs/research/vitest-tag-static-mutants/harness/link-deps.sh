#!/usr/bin/env sh
# Link the repository's installed (and patched) Vitest and Stryker packages into this
# harness. Run `make install` at the repository root first, then this script from here.
set -eu
store="$(cd ../../../../node_modules/.pnpm && pwd)"
mkdir -p node_modules/@stryker-mutator
ln -sfn "$(ls -d "$store"/vitest@5.0.2_*/node_modules/vitest | head -n 1)" node_modules/vitest
ln -sfn "$(ls -d "$store"/@stryker-mutator+core@10.0.0*/node_modules/@stryker-mutator/core | head -n 1)" node_modules/@stryker-mutator/core
ln -sfn "$(ls -d "$store"/@stryker-mutator+vitest-runner@10.0.0*/node_modules/@stryker-mutator/vitest-runner | head -n 1)" node_modules/@stryker-mutator/vitest-runner
