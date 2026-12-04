# Coverage reporting

Run `make help` for the coverage and CRAP targets. Workspace coverage and repository coverage answer different questions. The shared merger retains dependency hits for repository coverage. A workspace's CRAP score uses its own coverage report, so another workspace's tests cannot make its CRAP score look healthier. See the [merger](../packages/coverage-tools/src/coverage.mts), [CRAP source scope](../packages/coverage-tools/src/crap.config.mts), and [Turbo graph](../turbo.json).

[ADR 0015](adr/0015-scope-coverage-tool-cache-invalidation.md) explains the cache boundary around coverage tooling. [ADR 0014](adr/0014-run-vitest-node-projects-with-native-node.md) explains the native Node runner and why dependency hits stay out of Web's unit report.

## Converter maintenance

Vitest uses the stock V8-to-Istanbul converter. Changes to the converter, Vitest or compilation strategy require rerunning the coverage-tools workspace controls and full configured coverage.

## Branch counts

[The coverage lint rules](../packages/biome-test-rules/src/coverage-branches.ts) flag syntax known to misattribute V8 continuation ranges. [The reporter](../packages/vitest-config/src/repo-relative-json.ts) rejects negative counts.

When the reporter finds a negative count, identify the syntax that reproduces it. Search [WallpaperDB issues](https://github.com/rafaeltab/wallpaperdb/issues) and check the [coverage rules in Biome](../packages/biome-test-rules/src/coverage-branches.ts) for that pattern. If either already covers it, follow the existing guidance. If neither does, [file a WallpaperDB issue](agents/issue-tracker.md) with the smallest reproduction you can find and the observed count. Then try equivalent syntax and rerun coverage to verify that the count is correct and the tests still pass.

V8 information-loss cases, such as the yield range of an unadvanced generator, remain known limits. Crashed or forcibly terminated descendants may fail to flush recordings. Browser E2E and mutation execution use their own collection paths.
