---
name: improve-crap-loop
description: Improve CRAP scores one workspace at a time.
disable-model-invocation: true
---

# Strategy

Build a PR with small commits that improve both CRAP scores and code quality. Show how much the scores improved with a visualization in the final report.

We improve crap score workspace by workspace (selected workspace referred to as current workspace).

## Workspace checks

Prepare a set of commands you can run to verify the following things for the current workspace:

1. Format & lint
2. Gather the crap score
3. Verify tests are passing

NOTE: these commands may already exist, you might just have to note them down for yourself. For example, there might be a make command to run these for individual workspaces.

Record baseline CRAP scores. Reuse the same measurement setup.
Verify the tests for the current workspace are all passing, if they're not skip the current workspace, and inform the user of the failing test.

Use a faster test command if it gives the same CRAP report as the full suite. Run the full CRAP check before publishing the PR.

## Improvement loop

1. Pick a function above the max. Group related functions if one change can improve their scores. Skip targets with no worthwhile change. Move to the next workspace when no eligible targets remain.
2. Identify why the score is high for each target.
3. Apply the strategy for the cause and run local checks.
4. Commit locally and run $code-review against the parent commit. Fix in-scope findings.
5. After review, rerun the checks and recalculate CRAP. Require a lower score for each target or its highest-scoring replacement. For a deletion, confirm the target is gone.
6. If validation passes, amend the commit with the before and after scores or the confirmed deletion, then push. If validation fails, fix the iteration or set it aside and resume from the last accepted commit.
7. Refresh the list from the latest accepted report, including any new functions above the maximum.

## Strategies by cause

- Code is not reachable through the public interface
- Lack of tests covering the code
- Code is too complex
- Other reason, inform the user so they can iterate on the strategy, skip this target.

### Code not reachable

1. Use a subagent to determine why the code was added in the first place. Can use git history, t3 code threads, and logic.
2. Use a subagent to determine if that reason still applies, and is actually important.
   - If the code is not needed, remove it.
   - If the code is needed inform the user, this code is needed and can not be hit, so it is not fulfilling the purpose it is supposed to serve.

### Complex code

1. Use 3 subagents to prepare a code design that would be better suited
2. Use an independent review subagent to review the prepared designs, and choose the best one, or request the creation of a new one (for example, combining good elements from 2 designs).
3. Implement the design using TDD and the Choose a scope and By scope sections of $testing. Use existing tests where they cover the behavior. Follow [Writing tests](#writing-tests) for gaps.

### Lack of coverage

1. See writing tests section.

### Writing tests

1. Use a subagent to determine what tests would actually add value. (Do not tell this subagent about what specific line needs coverage! Just what function or module we're looking at.)
2. Implement those tests.
