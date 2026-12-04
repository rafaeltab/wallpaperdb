# Recognize GitHub delivery to main

Factory recognizes a merge into the repository's authenticated default branch, `main` in WallpaperDB. The GitHub response must identify the PR, its head, and its merge target. For a PR whose individual target is another stack layer, Factory uses GitHub's native stack record. The record must target `main` and show a merged prefix through the same PR, head and merge timestamp. Higher layers may remain open. A feature-branch-only merge supplies no delivery evidence. Git ancestry is only relevant when Factory verifies that a particular implementation base contains the required code. See the [landing adapter](../../src/adapters/github/landing.ts) and [GitHub stack merge behavior](https://docs.github.com/en/pull-requests/how-tos/merge-and-close-pull-requests/merging-stacked-pull-requests).

GitHub handles native stack merge behavior. After a partial merge of an ordinary stack, Factory leaves surviving PRs alone until a plan requests a rebase. Factory resumes retained maintenance journals across restart.

This replaces the feature-branch allowance in [the earlier landing decision](0011-use-reported-pr-merges-as-wdb-landing-evidence.md) and the ancestry-based landing and automatic descendant maintenance rules in [ADR 0003](0003-linearize-verified-unmerged-prerequisites.md) and [ADR 0009](0009-verify-main-rebases-and-review-reconstructed-heads.md).
