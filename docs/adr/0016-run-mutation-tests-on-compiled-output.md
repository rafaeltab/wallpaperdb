# Run mutation tests on compiled output

Mutation testing runs compiled tests natively, like ordinary Node tests, with no mutation-only source mode. Before Stryker starts, unbundled esbuild compiles the tests to `dist/mutation`. Stryker instruments the TypeScript source, and its `buildCommand` compiles that instrumented source with the same esbuild step inside its sandbox. Stryker reads its input files before running `buildCommand`, so tests compiled there are missing from its inputs: reports lose their test sources and earlier results cannot be reused. Compiling the tests first avoids that without remapping test identities.

Amendment: the tests were first compiled to `dist/compiled`, where the `build` task writes the output ordinary tests run on. Either task could then replace the other's files, so mutation testing compiles to a directory of its own.

Vitest's own configuration selects the tests, not Stryker's `testFiles` option. With `testFiles` set, Stryker 10 activates mutants in `beforeAll`, after modules have been imported, so a mutant in a module-level constant survives even when a test detects it.

## Considered options

Prototypes on Tags, Factory and User capabilities compared this with running TypeScript through the `tsx` loader and with Vitest's Vite module runner. All three produced the same verdicts and the same covering and killing tests. On a 195-mutant User Profile slice the warm runs took 1.6 s with split esbuild, 2.4 s with `tsx` and 2.0 s with Vite; cold runs took 50 s, 69 s and 45 s. Both alternatives would add a mutation-only way of loading source next to the compiled path ordinary tests use. Compiling with `tsc` gave the same results but was much slower: on Factory, `tsc --noCheck` took 8.7 s to emit tests where esbuild took 65 ms.
