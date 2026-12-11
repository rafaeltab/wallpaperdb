# Verify main rebases and review reconstructed heads

The current decisions revise the [review and CI requirements for managed rebases](0013-publish-managed-rebases-without-waiting-for-ci.md) and the [evidence required for landing](0014-recognize-github-delivery-to-main.md).

[Issue #759](https://github.com/rafaeltab/wallpaperdb/issues/759) permits agents to incorporate authenticated newer main history within the factory-selected base policy. The agent reports its actual comparison in the shared [versioned state response](../../../../packages/factory-capabilities/src/capabilities/job/contract.ts). The factory verifies remote main ancestry, the retained original boundary and issue-only suffix before carrying that comparison into immutable successor stages. Reporting a SHA cannot authorize a different feature base, dropped unmerged prerequisites or an agent-created stack. Missing issue code follows the existing dependency handback workflow.

The join adapter that normalized main-rooted layers was removed in [issue #1049](https://github.com/rafaeltab/wallpaperdb/issues/1049); that part of this decision is superseded by [explicit action plans](0012-execute-explicit-action-plans.md).

Changed heads require fresh local validation and independent Standards, Spec and Defects review. This supersedes the review carryover trade-off in [ADR 0003](0003-linearize-verified-unmerged-prerequisites.md), including simple conflict resolutions. Original review provenance remains separate from review of the reconstructed head. Managed conflict resolution uses retained operation identities and the shared state contract; an exact restack target, complete descendant inactivity and clean current HEAD gate acceptance. Publication and hosted CI remain separate gates, with dependents withheld until all are verified.

Advancement of main without a changed issue head or target does not invalidate successful CI or require another review. Unexpected bases, uncertain outcomes and stale observations remain retained recovery states. This decision authorizes no live deployment or production-state repair. See [recovery operations](../../OPERATIONS.md#rebase-comparisons).
