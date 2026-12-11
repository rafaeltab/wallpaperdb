# Keep execution authority in the factory

Maintainer-supervised agent threads did not reliably pick up new work while the maintainer was unavailable. The factory therefore owns durable admission, stage progression and external-result reconciliation in code, while T3 agents implement, review and publish work in dedicated threads and worktrees. This keeps progress independent of an interactive conversation without turning the service into an implementation agent.

The planner is advisory behind an application-owned interface. Semantic planning can recognize dependencies and likely conflicts, but factory policy validates the proposal and enforces authorization, explicit blockers and capacity before dispatch. Letting the planner directly launch work would make these guarantees depend on prompt compliance. Previewing a plan must not consume an admission.

Agent completion is a claim bound to the expected job, run and comparison, not permission inferred from arbitrary text. PR readiness remains distinct from verified landing; merging is the maintainer's responsibility. See the [planning contract](../../../../packages/factory-capabilities/src/capabilities/plan/contract.ts), [validation](../../../../packages/factory-capabilities/src/capabilities/plan/implementation.ts), [scheduler](../../../../packages/factory-capabilities/src/capabilities/plan/scheduler.ts) and [stage receipt verification](../../../../packages/factory-adapter-t3/src/stages.ts). The originating scope and trade-offs are recorded in [spec #571](https://github.com/rafaeltab/wallpaperdb/issues/571).

See [ADR 0012](0012-execute-explicit-action-plans.md) for action verification and dispatch and [ADR 0014](0014-recognize-github-delivery-to-main.md) for current landing evidence.
