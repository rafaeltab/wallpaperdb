# Run Vitest Node projects with native Node

Factory integration tests execute some modules in Vitest and launch the same modules in Node subprocesses. Vite's module runner rewrites imports and produces a second source map. The two maps can describe the same statement with different end columns. Istanbul can then credit the statement with hits from its enclosing loop.

Use the shared native config for Vitest projects that run in Node, including jsdom projects. Coverage tasks use unbundled JavaScript with source maps when the source needs transpilation. Source-only test commands can use the native Node runner with the TypeScript loader. Browser test projects use the shared browser config.

Tests control dependencies through explicit interfaces or objects. For example, a test can provide a file reader that stops after the first read, while ordinary execution uses Node's file reader. The [coverage guide](../coverage.md) describes the build and reporting paths.
