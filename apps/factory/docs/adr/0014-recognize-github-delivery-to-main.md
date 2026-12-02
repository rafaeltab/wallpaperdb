# Recognize GitHub delivery to main

Accepted target for [#912](https://github.com/rafaeltab/wallpaperdb/issues/912).

Factory uses GitHub merge evidence that the change reached `main`. A PR merged into an open feature branch does not qualify. A native stack merge into `main` can establish delivery for layers whose individual PRs targeted other layers. Git ancestry proof is unnecessary, including when a squash merge changes commit identities.

GitHub handles native stack merge behavior. After a partial merge of an ordinary stack, Factory leaves surviving PRs alone until a plan requests a rebase. This removes background branch rewriting when no work needs the resulting base.

This replaces the feature-branch allowance in [the earlier landing decision](0011-use-reported-pr-merges-as-wdb-landing-evidence.md) and the ancestry-based landing and automatic descendant maintenance rules in [ADR 0003](0003-linearize-verified-unmerged-prerequisites.md) and [ADR 0009](0009-verify-main-rebases-and-review-reconstructed-heads.md).
