# Execute explicit action plans

Accepted target for [#912](https://github.com/rafaeltab/wallpaperdb/issues/912).

Implicit base preparation makes Factory infer rewrites from an issue list and couples those rewrites to one scheduling cycle. The planner will propose additions to an explicit action plan. Factory accepts and persists actions, dependencies and results across cycles. Independent actions can run concurrently, and a later proposal can refer to work already underway. For example, two sibling implementations can publish independently and a rebase can wait for both PRs before putting one on top of the other.

Factory retains execution authority. The planner can propose implementation and rebase actions and can depend on Factory-owned conflict resolution and CI repair. Factory validates dependencies and rejects direct implementation-to-implementation dependencies. It reconciles uncertain outcomes before retrying or treating an action as failed. After permanent failure, the active plan drops the failed action and its transitive dependents. Independent work and published PRs remain available for replanning.

The scheduler calls one action runner. The runner delegates by action type to a strategy that resolves inputs and calls the owning capability. Implementation produces a published PR and head after accepted local validation and review. A managed rebase produces a published PR and head after reconciling its target. Hosted CI is a separate milestone. Downstream actions consume the typed results, and new implementation on a PR base still requires eligible CI evidence.

This replaces the implicit joins and batch-owned base preparation in [ADR 0003](0003-linearize-verified-unmerged-prerequisites.md), [ADR 0005](0005-build-planner-directed-bases-in-one-execution-cycle.md), and [ADR 0010](0010-launch-planned-batches-from-one-snapshot.md). Factory authority and uncertain-outcome handling continue to follow [ADR 0001](0001-keep-execution-authority-in-the-factory.md) and [ADR 0002](0002-preserve-claims-across-uncertain-external-outcomes.md).
