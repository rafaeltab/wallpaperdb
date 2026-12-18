# Project organization

Scope: module organization, documentation, and code comments apply project-wide. The backend architecture section applies only to backend applications and their supporting modules.

## Module organization

- All maintained code and scripts, including repository tooling and vendored code, must be owned by a pnpm workspace package. The root package may own repository-wide orchestration, scripts, and integration checks; a separate package is not required for every script.
- Each workspace declares its dependencies and exposes applicable build, lint, test, and type-check tasks through the standard package scripts. These tasks must participate in the shared Turbo task graph, with dependencies, inputs, outputs, and cache behavior declared for correct execution. Define only meaningful tasks; a package that exports TypeScript source does not need an empty build task.
- Put workspace-specific Turbo task definitions in that workspace's `turbo.json`. The [root configuration](../../turbo.json) defines shared defaults and tasks owned by the root package using `//#task`. Dependencies can reference tasks in a specific workspace using `package#task`. The [Biome rule](../../packages/biome-test-rules/src/turbo-task-ownership.grit) enforces this during lint.
- A backend capability lives under `src/capabilities/<name>/` and exposes a small interface through its `index.ts` entry point. External code and tests import only from that entry point. The entry names only the intended public contract: types, interfaces, service keys, errors, and deliberately public construction functions or layers. Put contract declarations in `contract.ts` and behavior, policy calculations, and layer construction in private implementation files. An entry may explicitly re-export a public layer or function from its implementation file; it must not contain the implementation or use wildcard exports. Avoid abstractions that merely delegate.
- Mechanically enforce architectural dependencies: package export maps protect package interfaces, while dependency-graph checks protect capability entry points, inward dependency direction, and acyclicity.
- Every deployable backend application opts in to the shared architecture check when created. An existing application opts in when it adopts capability architecture. The directories under `src/capabilities/` define capability ownership; do not duplicate that list in `quality.config.json`. The config declares other local boundaries and permitted external dependencies. Its `lint:architecture` package script invokes the shared checker. The repository lint pipeline runs that task through Turbo; direct package `lint` scripts cover their own lint commands. The application owner maintains its boundary configuration, while changes to the shared checker and its regression tests are repository tooling changes. See the [checker](../../scripts/check-architecture.ts), [gateway configuration](../../apps/gateway/quality.config.json), [Turbo task graph](../../turbo.json), and [Make lint entry point](../../Makefile).
- Use shared packages for cohesive modules whose stable semantics are genuinely common to actual consumers, with a deliberate interface and clear ownership. Keep context-specific meanings local and accept small duplication when sharing would couple them; shared packages must not depend on deployable applications.
- Filename conventions must not impose mandatory architectural role suffixes.
- Authored source, test, script, and Markdown files must stay within 20,000 characters. Files that already exceed the limit are listed with their recorded size in the [baseline](../../scripts/file-size-baseline.json) and must not grow; split rather than add entries. After shrinking or removing a baselined file, run `make run PACKAGE=root SCRIPT=file-size:shrink-baseline`, which only lowers or removes entries. The [checker](../../scripts/check-file-size.ts) defines which files are excluded and runs in `make lint`.

## Documentation

- For skills, these rules apply to repository-authored skills and our local additions or edits to third-party skills. Untouched third-party skill content, including supporting references, is exempt; a local customization does not require rewriting unrelated upstream content.
- Keep inline code comments and JSDoc minimal by default: express behavior and contracts through types, clear names, and tests, and write a comment only when a genuinely non-obvious invariant, external limitation, or operational constraint cannot be expressed clearly that way. Never restate behavior or duplicate executable contract tests in comments.
- Delete stale, redundant, or contradictory comments rather than expanding or wordsmithing prose.
- Refer to skills using `$<skillname>` syntax, such as `$write-readme`, rather than Markdown links.
- Creating or editing README files requires $write-readme.
- `AGENTS.md` must contain only instructions necessary for at least 90% of coding agents working in its scope. Specialized guidance belongs in skills or linked documents with explicit reading triggers.
- Creating or editing documentation, skills, or `AGENTS.md` requires $writing-documentation.

## Backend architecture

- Each independently deployable backend application is one hexagon. Its capabilities are vertical, deep modules inside that hexagon; neither the monorepo, individual capabilities, nor shared packages are automatically separate hexagons.
- Domain and application code depend inward; driving and driven adapters translate external concerns at the application boundary.
- Strategic DDD is mandatory for backend capabilities. Every capability belongs to exactly one bounded context and uses its ubiquitous language in code, tests, ports, events, and documentation. A context may contain several capabilities, while an application should normally serve one context.
- Domain and persistence models remain private to their bounded context. Cross-context public contracts are translated into the receiving context's model; a shared domain kernel requires an explicit documented exception.
- Each application exclusively owns its private mutable persistence. Shared immutable assets may be consumed directly from object storage when every object has one owning producer, consumer permissions are limited to their needs, and lifecycle responsibility is explicit. Only the owner may delete an object, and changed content receives a new logical identity.

When designing backend behavior, follow [application and domain guidelines](application-and-domain.md). When exchanging facts between applications, follow [distributed contracts](distributed-interactions.md#contracts). For resources shared within an application, follow [composition and lifecycle ownership](composition-and-operations.md#configuration-and-lifecycle).
