# Stack publication and recovery

Preserve published history and external work; obtain authorization before rewriting published commits.

## Publishing

Keep each layer's last verified published tip separate from remote-tracking refs. Before pushing, verify remote heads match those expectations. Push using [explicit expected-value leases](https://git-scm.com/docs/git-push#Documentation/git-push.txt---force-with-leaseltrefnamegtltexpectgt), expecting absence for a new branch. Read back each published head; investigate mismatches before retrying. Publish changed layers bottom to top.

Register native membership with [gh stack link](https://github.com/github/gh-stack/blob/v0.2.1/skills/gh-stack/references/commands.md#link) and verified PR URLs once two PRs exist. Pass `--remote <publishing-remote>` to every `link` invocation. PR URLs avoid branch pushes and local catalog initialization. Preserve complete existing membership, including merged PRs; append new PRs rather than replacing the stack with unmerged members alone. Before numeric add mode, reject a same-named local branch because the [pinned CLI](https://github.com/github/gh-stack/blob/v0.2.1/cmd/link.go#L164) otherwise interprets it as a branch argument. Verify native order and readiness afterward.

## Restacking

Restack only on the user's explicit instruction. Restacking covers rebasing layers onto an updated `main`, rebasing upper layers onto changed lower layers, and refreshing upper layers after a lower-layer repair. Until instructed, report conflicts with `main` and stale layers, naming each affected layer, and continue other work. Within a stack this rule overrides the rebase authority in the [PR history policy](../../../wallpaperdb/publish-pr/references/history-and-evidence.md#pull-request-history) and $babysit-pr: a ticket thread reports base conflicts in place of conflict freedom and completes the rest of publication, including its issue evidence. The expected pattern is one restack at the end of the spec.

For an instructed restack, record old parent boundaries before changing refs. Wait for active work to finish and require clean owning worktrees. Rebase each layer in its ticket's worktree, bottom to top, using [rebase --onto](https://git-scm.com/docs/git-rebase#_transplanting_a_topic_branch_with_onto) to move only that layer's commits onto its new parent.

Refresh issue evidence after rewrites. Keep required validation for the resulting tree; reuse validation only when the tested tree and required context remain identical. Assess layer and complete-spec review applicability before dispatching fresh reviews. Retain equivalent evidence with its original provenance, and review material or unresolved changes and their interactions through the affected $do-work and complete-spec reviewers. Republish with explicit leases and verify targets and native membership.
