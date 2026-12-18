---
name: babysit-pr
description: Fix CI failures on a pull request until every check is green, then mark it ready. Use to babysit a published PR.
---

Fix only CI failures. Leave review comments alone; the user runs $fix-pr-review-comments for those.

1. Wait for CI. When a check fails, read its logs before you change or rerun anything.
2. If the PR caused the failure, fix it and push. If the fix substantially changes behaviour, run $review-loop for one round on it.
3. If a test is flaky and the PR didn't cause it, quarantine it:
   1. Find or create an issue for the flaky test. Quote only the log lines that show the failure, with secrets redacted.
   2. Add the `status/flaky` and `status/quarantined` tags to the test. Commit with the issue link and push.
4. If an outage caused the failure, such as a runner, action download, or external service, rerun the failed jobs. Rerun a failure at most twice per commit.
5. Repeat until every check is green. If you can't fix a failure, stop and report it.
6. Mark the PR ready for review.

Report the PR link and any flaky-test issues.
