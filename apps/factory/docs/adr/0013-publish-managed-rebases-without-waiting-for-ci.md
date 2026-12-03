# Publish managed rebases without waiting for CI

Accepted target design.

Requiring new validation and review for every rewritten head repeats checks on unchanged implementations and delays the rest of the stack. A managed rebase moves one PR onto a branch or PR destination. It pins the old replay boundary, destination, and expected head through publication. It tries Git in an isolated worktree, aborts on conflict and uses an agent to resolve it. It pushes with an explicit expected-head lease and reconciles the requested PR target before completing. A rejected lease calls for re-observation.

A clean rebase skips fresh local validation and review. The agent reports whether a conflict resolution is simple or complex. Clean rebases and simple resolutions can carry forward an earlier passing CI result for the unchanged implementation while current CI runs. A complex resolution receives focused review and requires fresh passing applicable CI before new work starts on it. A known applicable failure on the current head blocks new starts and enters Factory repair. Applicability follows [#911](https://github.com/rafaeltab/wallpaperdb/issues/911).

Managed clean-rebase publication skips the checkout's pre-push hook. Push signing follows Git configuration, and the remote enforces its normal receive rules.

Existing PRs can rebase as soon as the preceding rebase publishes. Native GitHub stack registration follows publication, and a registration-only failure can be reported while work continues on a valid base.

During the [clean-rebase rollout](https://github.com/rafaeltab/wallpaperdb/issues/914), this policy applies to explicit rebase actions. Factory leaves a topic with merge commits in the replay range for reconciliation because Git can drop edits made in a merge commit. Factory saves the pinned comparison and then the clean replay head before publishing. A later rebase can consume the published result after Git and GitHub confirm the head and target, even while the checks shown on the board are running. The existing CI policy still controls eligibility for new implementation. The retained join path follows its existing review policy until cutover.

When Git reports a conflict, Factory aborts the automatic replay and saves the pinned comparison with a stable conflict-resolution action in the plan. The owning rebase reserves a concurrency slot before starting the agent and retains it while resolution or review is unresolved. It resumes the same isolated agent operation across retries. The reservation consumes no issue admission. Git replay, publication and target reconciliation can proceed without an agent slot. The planner can depend on that action or consume its published PR, and Factory completes the conflict-resolution action with the rebase after verifying the remote head and target. A complex resolution checkpoints its candidate before focused review. The review receipt must match the head Factory will publish. The resolved head must descend from the pinned destination and exclude any prior target history that destination dropped.

A complex resolution ends the chain of reusable CI evidence. A subsequent clean rebase or simple resolution can retain a pass recorded on or after the complex resolution. Conflict publication uses the same lease and target checks as clean publication and runs the normal Git pre-push hook.

An active managed checkpoint reserves its topic and target against conflicting managed rebases and retained maintenance claims. A fresh managed pin also waits for an overlapping retained branch publication to reconcile. The retained operation can finish CI and stack registration separately once its branch comparisons are published. Independent branch work can continue during reconciliation.

When a target branch is force-pushed, Factory uses the earlier base heads recorded in the PR's timeline to pin the topic's old fork point. Git verifies the boundary against the topic's pinned head. Incomplete history leaves the PR for reconciliation. [GitHub base-ref force-push events](https://docs.github.com/en/graphql/reference/pulls#baserefforcepushedevent)

This replaces the managed-rebase review and CI rules in [ADR 0003](0003-linearize-verified-unmerged-prerequisites.md) and [ADR 0009](0009-verify-main-rebases-and-review-reconstructed-heads.md). The decision in ADR 0009 about an implementation agent incorporating newer main history remains separate.
