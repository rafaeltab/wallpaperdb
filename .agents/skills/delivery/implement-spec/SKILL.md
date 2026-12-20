---
name: implement-spec
description: Implement a spec's tickets as a stack of ready PRs with green CI.
disable-model-invocation: true
---

Spec in, stack of ready PRs with green CI out.

The stack is the trunk. It starts on the stack's base branch: the branch the user names, or `main`. Tickets join it one at a time and stay on it. The frontier is the tickets whose blockers are all on the trunk.

Run each ticket in its own worker: a T3 thread in a new worktree, or a subagent if the user asks for one. Name each worker thread `SUPERVISED: <ticket title>`, so the user can tell they don't control it, and group the worker threads and this thread with `t3_thread_group`. Use the same worker for everything on its ticket. Brief workers with links to the spec, ticket, and notes instead of restating them. You coordinate and don't implement tickets yourself.

Launch worker threads with `notifyOnCompletion: true`. End each brief, and each later message that gives a worker thread work, with this thread's id and a request to report here with `t3_thread_send` when that work is done or needs a decision. A worker's turn can end before its work does. Between reports, end your turns.

1. Read the spec and its tickets, and work out which tickets block which.
2. If the tickets need exploration, have a subagent explore the relevant code and docs and save notes outside the repository. Link the notes in every worker brief.
3. Start a worker for each ticket on the frontier. Branch it from the top of the trunk, or the stack's base branch while the trunk is empty. Have it run $do-work, publishing a PR that targets the top of the trunk. Tell it that you own the stack, so it publishes without joining one.
4. Join finished tickets to the trunk one at a time. Join tickets that other tickets wait on first, then the rest in the order they finished. To join a ticket, have its worker:
   1. Rebase onto the top of the trunk, retarget its PR there, and add it to the stack with `gh stack link`.
   2. Run `make ci` if resolving conflicts changed code. If those changes are substantial, run $review-loop for one round on them.
   3. Run $babysit-pr until CI is green.
5. After each join, start workers for the new frontier, as in step 3.
6. When a fix lands on a trunk PR and its CI is green, rebase the PRs above it in stack order. Don't re-review or run `make ci` for this; $babysit-pr keeps them green.
7. When every ticket is on the trunk with green CI, run $code-review on the whole stack against the spec. Have a new worker fix its findings on a branch from the top of the trunk, publish them as one more PR on top of the stack, and run $babysit-pr until CI is green.
8. Report the PR links in stack order.
