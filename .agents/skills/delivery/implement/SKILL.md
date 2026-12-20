---
name: implement
description: Implement and validate a change, stopping before independent review and PR publication. Use for the implementation stage or from do-work.
---

## Build context

1. If there is an issue, read it, its parent spec, and its blockers. Check that it is open and its blockers are ready, then claim it before you edit code.
2. Read the relevant code. Ask about missing requirements. Write a checklist.

## Implement

1. Work in small increments. Use $tdd where possible, and only documented test seams. Commit each increment before the next. Follow any acceptance checks from the issue or the user.
2. Run quick checks and single test files as you go. Before the final full `make ci`, run `make check-package PACKAGE=<workspace>` for each workspace you changed.
3. Confirm the change works, and show it working, for example with a recording of visible UI changes.

## Deliver

When the work is committed and `make ci` passes, report what you changed and show the demonstration. If required work, a failing check, or a scope decision is still open, report the blocker instead. Don't review or publish.
