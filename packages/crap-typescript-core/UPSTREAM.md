# Vendored CRAP analyzer

This directory contains the source modules used by WallpaperDB's shared CRAP tooling from [`@barney-media/crap-typescript-core` 0.5.2](https://github.com/fabian-barney/crap-typescript/tree/57694795d6cb66fc0a3986646e236606d999d9f7/packages/core).

- Upstream repository: <https://github.com/fabian-barney/crap-typescript>
- Upstream revision: `57694795d6cb66fc0a3986646e236606d999d9f7`, tag `v0.5.2`.
- License: [Apache-2.0](LICENSE), retained verbatim. That revision contains no NOTICE file.
- Original paths: `packages/core/src/` and `packages/core/test/`. Filenames and source layout are preserved for comparison with upstream.

WallpaperDB maintains this copy as the private `@wallpaperdb/crap-typescript-core` workspace so callback discovery and coverage attribution can mature in repository use before an upstream contribution. The shared command remains [coverage-tools CRAP command](../coverage-tools/src/crap.mts). Upstream CLI orchestration and report renderers are omitted because WallpaperDB owns those policies already. The local `src/index.ts` exposes the consumed subset through the package export. The retained Git file selection uses the vendored runner, whose timeout contract is covered by [command-timeout.test.ts](test/command-timeout.test.ts).

[Issue #239](https://github.com/rafaeltab/wallpaperdb/issues/239) tracks evaluation and a possible contribution after sustained repository use.

Local changes include JavaScript source selection and parsing, maintained `.mts` source selection with declaration files excluded, callback discovery and display names, full source ranges for function identity, source-body coverage ownership, conservative handling of incomplete legacy V8 reports, synthetic function-entry branch filtering, and retention of function counters. The new regressions live beside the imported tests. The root workspace owns [live provider integration tests](../../test/integration/crap-provider.test.ts) that exercise the repository's installed Vitest 3 and gateway Vitest 5, including Effect generator behavior and legacy coverage compatibility. Repository-specific orchestration and coverage policy stay outside the vendored modules.

Keep imports and unrelated upstream code stable when making changes. Modified upstream files carry a notice referring to this document. The package's [Biome configuration](biome.json) deliberately limits linting and formatting to workspace JSON files and the Vitest configuration. Imported source and test formatting remains unchanged to keep comparisons with upstream focused on behavioral changes.

The [package scripts](package.json) and [root Makefile](../../Makefile) define verification. Include the [root provider contracts](../../test/integration/crap-provider.test.ts) when changing coverage attribution across Vitest versions.

Compare changes against the pinned revision before preparing an upstream contribution, retaining the license and any future upstream notices when refreshing this copy.
