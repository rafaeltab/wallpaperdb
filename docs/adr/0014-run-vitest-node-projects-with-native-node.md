# Run Vitest Node projects with native Node

Factory integration tests execute some modules in Vitest and launch the same modules in Node subprocesses. Vite's module runner rewrites imports and produces a second source map. The two maps can describe the same statement with different end columns. Istanbul can then credit the statement with hits from its enclosing loop.

Use the shared native config for Vitest projects that run in Node, including jsdom projects outside `apps/web`. Coverage tasks use unbundled JavaScript with source maps when the source needs transpilation. Source-only test commands can use the native Node runner with the TypeScript loader. Browser test projects use the shared browser config.

Web's Node and jsdom projects use Vite to load frontend source. They load shared dependencies through Node from their published builds and report coverage for Web source. Vitest can use Vite-transformed source to convert the V8 ranges of a dependency that ran natively. Shared package coverage comes from the suites configured to measure those packages.

Native Node tests control dependencies through explicit interfaces or objects. For example, a test can provide a file reader that stops after the first read, while ordinary execution uses Node's file reader. The [coverage guide](../coverage.md) describes the build and reporting paths.
