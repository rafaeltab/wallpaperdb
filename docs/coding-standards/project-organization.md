# Project organization

Scope: module organization and code comments apply project-wide. The backend architecture section applies only to backend applications and their supporting modules.

## Module organization

- All maintained code and scripts, including repository tooling and vendored code, belong to a pnpm workspace package. The root package may own repository-wide scripts and checks.
- Each workspace declares its dependencies and exposes its build, lint, test, and type-check tasks as package scripts in the shared Turbo task graph, with their dependencies, inputs, and outputs declared. Define only meaningful tasks; a package that exports TypeScript source needs no build task.
- Put workspace-specific Turbo tasks in that workspace's `turbo.json`. The [root configuration](../../turbo.json) holds shared defaults and root-owned tasks. [turbo-task-ownership.grit](../../packages/biome-test-rules/src/turbo-task-ownership.grit) enforces this. Tests that run Turbo on fixtures use [`isolatedTurboEnvironment`](../../scripts/lib/turbo-environment.ts), with `--log-order=stream` when they read task log lines.
- A backend capability lives under `src/capabilities/<name>/` and exposes a small interface through its `index.ts` entry point. External code and tests import only from that entry point. The entry names only the intended public contract: types, interfaces, service keys, errors, and deliberately public construction functions or layers. Put contract declarations in the contract module, `contract.ts` plus optional modules under `contract/`, and behavior, policy calculations, and layer construction in private implementation files. An entry may explicitly re-export a public layer or function from its implementation file; it must not contain the implementation or use wildcard exports. Avoid abstractions that merely delegate.
- Mechanically enforce module boundaries. Package export maps protect package interfaces. The [architecture checker](../../packages/architecture-checker/src/application.ts) enforces entry points that only re-export by name, the contract module, inward dependency direction, adapter isolation, and acyclicity. [Knip](../../knip.json) rejects unused files and exports; register any entry file it can't infer, such as a worker, subprocess fixture, or script, as an `entry` in `knip.json`.
- Every backend application opts in to the architecture check with a `quality.config.json` and a `lint:architecture` script; [workspace discovery](../../packages/architecture-checker/src/workspaces.ts) requires it. The directories under `src/capabilities/` define capability ownership, so don't list them in the config.
- Use shared packages for cohesive modules whose stable semantics are genuinely common to actual consumers, with a deliberate interface and clear ownership. Keep context-specific meanings local and accept small duplication when sharing would couple them; shared packages must not depend on deployable applications.
- Filename conventions must not impose mandatory architectural role suffixes.
- Authored source, test, script, and Markdown files stay within the limit in [`limit-file-size.config.ts`](../../limit-file-size.config.ts). Files in the [baseline](../../.limit-file-size/baseline.json) must not grow; split them rather than adding entries. After shrinking a baselined file, tighten the baseline with `make run PACKAGE=root SCRIPT=lint:file-size ARGS=--write` (`limit-file-size --write`). To accept growth, rewrite it with `ARGS='baseline create --force'`.

## Code comments

- Keep inline code comments and JSDoc minimal by default: express behavior and contracts through types, clear names, and tests, and write a comment only when a genuinely non-obvious invariant, external limitation, or operational constraint cannot be expressed clearly that way. Never restate behavior or duplicate executable contract tests in comments.
- Delete stale, redundant, or contradictory comments rather than expanding or wordsmithing prose.

## Backend architecture

- Each independently deployable backend application is one hexagon. Its capabilities are vertical, deep modules inside that hexagon; neither the monorepo, individual capabilities, nor shared packages are automatically separate hexagons.
- Domain and application code depend inward; driving and driven adapters translate external concerns at the application boundary.
- Strategic DDD is mandatory for backend capabilities. Every capability belongs to exactly one bounded context and uses its ubiquitous language in code, tests, ports, events, and documentation. A context may contain several capabilities, while an application should normally serve one context.
- Domain and persistence models remain private to their bounded context. Cross-context public contracts are translated into the receiving context's model; a shared domain kernel requires an explicit documented exception.
- Each application exclusively owns its private mutable persistence. Shared immutable assets may be consumed directly from object storage when every object has one owning producer, consumer permissions are limited to their needs, and lifecycle responsibility is explicit. Only the owner may delete an object, and changed content receives a new logical identity.

When designing backend behavior, follow [application and domain guidelines](application-and-domain.md). When exchanging facts between applications, follow [distributed contracts](distributed-interactions.md#contracts). For resources shared within an application, follow [composition and lifecycle ownership](composition-and-operations.md#configuration-and-lifecycle).
