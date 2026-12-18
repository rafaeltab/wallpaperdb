---
name: review-loop
description: Review a change, fix what the reviews find, and review again, up to 3 rounds. Use before publishing, from do-work, or when asked for one round after publication.
---

Review the change against its base: the predecessor PR's branch, or the default branch. Run at most 3 rounds, or 1 if the caller asks for one.

1. In parallel subagents, run $code-review for Standards and Spec, and $review-agent for Defects.
2. Check each finding against the code and the issue. Dismiss findings in a category the [tool-enforced boundary](references/tool-enforced-boundary.md) lists when `make lint`, `make check-types`, and `format:check` pass. For a claimed bug, reproduce it with a failing test before fixing it.
3. Fix valid P0–P2 findings in new commits. Ignore P3 findings.
4. Fix only what the issue asks for. If a fix needs work the issue didn't ask for, open a follow-up issue labelled `needs-triage` instead. If that finding is P0 or P1, ask the user.
5. If you fixed a P0 or P1 finding and rounds remain, run `make check` and the tests that cover your fixes, then start the next round.

Report the P0 and P1 findings still open, and any follow-up issues. Drop the rest.
