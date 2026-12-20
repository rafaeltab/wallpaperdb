---
name: publish-pr
description: Publish a change as a PR. Use for the publication stage or from do-work.
---

1. Push the branch without overwriting commits someone else published. If the branch already has a PR, update it instead of opening another.
2. Target the predecessor PR's branch if there is one, otherwise the default branch. If the caller says a coordinator owns the stack, create the PR with `stack: false`; the coordinator adds it to the stack later.
3. Write the body with $pr. Close the issue if there is one, and show the change working, with a recording for visible UI changes ($pr-video-attachment).
4. Check that the PR has no conflicts with its base.
5. Link the PR in T3.

Report the PR link.
