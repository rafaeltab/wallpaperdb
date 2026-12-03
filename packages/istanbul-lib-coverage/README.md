# Istanbul coverage

`@wallpaperdb/istanbul-lib-coverage` is WallpaperDB's private copy of Vitest's Istanbul coverage library. It lets [coverage-tools](../coverage-tools/) merge test reports using source maintained in this repository.

## Capabilities

- Merge statement, branch, and function counters from multiple runs.
- Summarize coverage and expose coverage maps to report renderers.

## Upstream

The source and all five test files come from [Vitest's Istanbul fork at v2.1.1](https://github.com/vitest-dev/istanbuljs/tree/f78a50679cacc2d45f262038722dac215b419180/packages/istanbul-lib-coverage). The [license and copyright notices](LICENSE) are retained. Relative imports have explicit ESM extensions for the repository's TypeScript build. The coverage summary constructor test uses assertions that count toward the shared Vitest assertion requirement. The [workspace scripts](package.json) and [Vitest config](vitest.config.ts) replace upstream's monorepo wrappers.
