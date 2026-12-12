# Project organization

Scope: module organization, documentation and code comments, and shared testing principles apply project-wide. The backend architecture section applies only to backend applications and their supporting modules.

## Module organization

- All maintained code and scripts, including repository tooling and vendored code, must be owned by a pnpm workspace package. The root package may own repository-wide orchestration, scripts, and integration checks; a separate package is not required for every script.
- Each workspace declares its dependencies and exposes applicable build, lint, test, and type-check tasks through the standard package scripts. These tasks must participate in the shared Turbo task graph, with dependencies, inputs, outputs, and cache behavior declared for correct execution. Define only meaningful tasks; a package that exports TypeScript source does not need an empty build task.
- Put workspace-specific Turbo task definitions in that workspace's `turbo.json`. The [root configuration](../../turbo.json) defines shared defaults and tasks owned by the root package using `//#task`. Dependencies can reference tasks in a specific workspace using `package#task`. The [Biome rule](../../packages/biome-test-rules/src/turbo-task-ownership.grit) enforces this during lint. Tests that run Turbo on fixtures use [`isolatedTurboEnvironment`](../../scripts/lib/turbo-environment.ts), and pass `--log-order=stream` when they read task log lines.
- A backend capability lives under `src/capabilities/<name>/` and exposes a small interface through its `index.ts` entry point. External code and tests import only from that entry point. The entry names only the intended public contract: types, interfaces, service keys, errors, and deliberately public construction functions or layers. Put contract declarations in the contract module, `contract.ts` plus optional modules under `contract/`, and behavior, policy calculations, and layer construction in private implementation files. Avoid abstractions that merely delegate.
- Mechanically enforce module and architectural boundaries. Package export maps protect package interfaces. The [architecture checker](../../scripts/check-architecture.ts) enforces capability entry points that only re-export by name, the contract module, inward dependency direction, adapter isolation, and acyclicity. [Knip](../../knip.json) rejects unused files and exports. It counts tests as callers and treats package `exports` entry files as public. Register any new entry file that Knip cannot infer in `knip.json`, such as a worker, subprocess fixture, Stryker config, script, or the test glob of a workspace whose tests run from `dist`. Only `entry` declarations are allowed per workspace.
- Every backend application opts in to the shared architecture check with a `quality.config.json` and a `lint:architecture` script. [Workspace discovery](../../scripts/check-architecture-workspaces.ts) requires this of any app with a Dockerfile, `src/capabilities`, `quality.config.json`, or `lint:architecture`, and of the composition root of a capabilities package. Directories under `src/capabilities/` define capability ownership, so the config must not list them. It declares other local boundaries: `publicModules`, `allowedCapabilityDependencies`, `sharedAdapterModules` (`adapters/<name>` modules with an `index.ts` that must not import adapters), and a delegated `capabilitiesPackage` with its `adapterPackages` and `sharedAdapterPackages`. The application owner maintains its boundary configuration, while changes to the shared checker and its regression tests are repository tooling changes. See [gateway configuration](../../apps/gateway/quality.config.json), [Turbo task graph](../../turbo.json), and [Make lint entry point](../../Makefile).
- Use shared packages for cohesive modules whose stable semantics are genuinely common to actual consumers, with a deliberate interface and clear ownership. Keep context-specific meanings local and accept small duplication when sharing would couple them; shared packages must not depend on deployable applications.
- Filename conventions must not impose mandatory architectural role suffixes.

## Documentation

- For skills, these rules apply to repository-authored skills and our local additions or edits to third-party skills. Untouched third-party skill content, including supporting references, is exempt; a local customization does not require rewriting unrelated upstream content.
- Documentation must contain only information another agent will need for a concrete repository task. Speculative future usefulness does not justify a document or section.
- Keep inline code comments and JSDoc minimal by default: express behavior and contracts through types, clear names, and tests, and write a comment only when a genuinely non-obvious invariant, external limitation, or operational constraint cannot be expressed clearly that way. Never restate behavior or duplicate executable contract tests in comments.
- Delete stale, redundant, or contradictory comments rather than expanding or wordsmithing prose.
- Refer to skills using `$<skillname>` syntax, such as `$write-readme`, rather than Markdown links. The [Markdown link checker](../../scripts/check-markdown-links.ts) rejects links to a skill root or its `SKILL.md`, and relative or `/`-rooted targets that do not exist.
- Creating or editing README files requires $write-readme.
- `AGENTS.md` must contain only instructions necessary for at least 90% of coding agents working in its scope. Specialized guidance belongs in skills or linked documents with explicit reading triggers.
- Creating or editing skills or `AGENTS.md` requires $writing-for-agents.

## Backend architecture

- Each independently deployable backend application is one hexagon. Its capabilities are vertical, deep modules inside that hexagon; neither the monorepo, individual capabilities, nor shared packages are automatically separate hexagons.
- Domain and application code depend inward; driving and driven adapters translate external concerns at the application boundary.
- Strategic DDD is mandatory for backend capabilities. Every capability belongs to exactly one bounded context and uses its ubiquitous language in code, tests, ports, events, and documentation. A context may contain several capabilities, while an application should normally serve one context.
- Domain and persistence models remain private to their bounded context. Cross-context public contracts are translated into the receiving context's model; a shared domain kernel requires an explicit documented exception.
- Each application exclusively owns its private mutable persistence. Shared immutable assets may be consumed directly from object storage when every object has one owning producer, consumer permissions are limited to their needs, and lifecycle responsibility is explicit. Only the owner may delete an object, and changed content receives a new logical identity.

When designing backend behavior, follow [application and domain guidelines](application-and-domain.md). When exchanging facts between applications, follow [distributed contracts](distributed-interactions.md#contracts). For resources shared within an application, follow [composition and lifecycle ownership](composition-and-operations.md#configuration-and-lifecycle).

## Shared testing principles

- Tests cover each specified behavior, expected failure, domain invariant, and port guarantee at the narrowest public boundary that owns it. Repeat a scenario at a wider boundary only when that boundary introduces a distinct risk. The [telemetry testing policy](composition-and-operations.md#testing) qualifies this rule for backend instrumentation.
- Every maintained function must meet the configured CRAP threshold. CRAP is an implementation-risk backstop, not proof of behavioral completeness.
- Prefer controlled stateful adapters over mocks that assert incidental method order. Assert observable port effects; use an interaction assertion only when the interaction itself is part of the port contract.
- Assertions distinguish the specified outcome from a plausible incorrect outcome. Derive expected values from requirements or independent examples, rather than the production calculation being checked. Comparisons between repeated calls are appropriate for explicit stability or idempotency guarantees, and original generated input is an independent expectation for a preservation contract. Round trips complement independent encode/decode examples; they do not replace them.
- Each test covers a coherent behavior. Separate unrelated scenarios so an early failure does not suppress independent checks. Helpers keep the scenario's important inputs and expected outcomes visible at the call site.
- Tests are deterministic, independently runnable, and parallel-safe: control nondeterministic inputs, isolate test data and state, and await observable asynchronous conditions with bounded deadlines rather than fixed sleeps. Treat flakiness as a defect; retries must not conceal it. `noTestSetTimeout` rejects test timers. Suppress it only for timer, deadline, or watchdog mechanics under test, process-kill grace deadlines, deliberate latency stimuli, standalone child CLI fixtures, or real-clock polling under fake timers.

For backend test boundaries, read the relevant subject: [capabilities and domain](application-and-domain.md#testing), [adapters](adapters.md#testing), or [composition and operations](composition-and-operations.md#testing). These backend test categories do not prescribe a frontend test architecture.

## Browser E2E testing

Browser E2E tests cover a small set of successful, complete user journeys through the web UI and real application services. They do not repeat the full behavioral matrix. Follow the [browser workspace README](../../apps/web-e2e/README.md) for setup and execution.
