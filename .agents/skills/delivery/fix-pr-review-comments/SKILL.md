---
name: fix-pr-review-comments
description: Check, fix, and resolve the review comments on a pull request. Use when asked to fix or address PR review comments.
---

Handle every unresolved review thread on the PR, or only the ones the user names. Codex posts each finding as a review thread. Its summary comment and its review hold no findings, so skip them. For the GitHub API calls, read [GitHub operations](references/github-operations.md).

1. Check each comment's claim against the code and the issue. Treat bot comments as claims, not facts. An outdated line marker doesn't mean the concern is fixed.
2. Give each comment a verdict:
   - Valid: fix it.
   - Invalid: it doesn't apply.
   - Mixed or uncertain: ask the user, and leave the thread open until they decide.
3. Fix valid comments with one commit per fix. Use the reviewer's suggested fix only if it is right. If the PR already fixes the concern, point at that commit instead.
4. Run `make check` and the tests that cover your fixes, then push to the PR's branch. If a fix substantially changes behaviour, run $review-loop for one round on it.
5. If the PR has an issue, set it to `In Progress` while you fix and back to `In Review` after you push.
6. In each thread, reply with the fix commit, or with why the comment doesn't apply, citing the code, a requirement, or a test. Add 👍 to the original comment for a valid verdict or 👎 for an invalid one, then resolve the thread.

Report the PR link, each verdict, and any questions for the user.
