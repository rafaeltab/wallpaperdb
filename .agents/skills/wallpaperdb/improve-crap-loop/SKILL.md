---
name: improve-crap-loop
description: Improve CRAP scores one workspace at a time.
disable-model-invocation: true
---

# Strategy

We improve crap score workspace by workspace (selected workspace referred to as current workspace).

Prepare a set of commands you can run to verify the following things for the current workspace:
1. Format & lint
2. Gather the crap score
3. Verify tests are passing

NOTE: these commands may already exist, you might just have to note them down for yourself. For example, there might be a make command to run these for individual workspaces.

Gather the crap scores for the current workspace
Verify the tests for the current workspace are all passing, if they're not skip the current workspace, and inform the user of the failing test.

From here we work iteratively:
1. Identify a target for improvement, if no target can be found we continue to the next workspace.
2. Determine what the main cause is of the score being too low.
3. Apply the strategy for the cause
4. Verify all tests and checks still pass locally.
5. Use $code-review for only the change in this target iteration and fix any of the issues it highlights
6. Commit and push the changes
7. Recalculate CRAP for this target (if it has not been replaced) and make sure this was an improvement.
8a. Iterate on this target if the desired score has not been reached and a good improvement was possible during the current iteration.
8b. If the score target has been reached, or no good improvement was possible start back at 1 of this section.

Causes:
- Code is not reachable through the public interface
- Lack of tests covering the code
- Code is too complex
- Other reason, inform the user so they can iterate on the strategy, skip this target.

Code not reachable:
1. Use a subagent to determine why the code was added in the first place. Can use git history, t3 code threads, and logic.
2. Use a subagent to determine if that reason still applies, and is actually important. 
3a. If the code is not needed, remove it. 
3b. If the code is needed inform the user, this code is needed and can not be hit, so it is not fulfilling the purpose it is supposed to serve.

Complex code:
1. Use 3 subagents to prepare a code design that would be better suited
2. Use an independent review subagent to review the prepared designs, and choose the best one, or request the creation of a new one (for example, combining good elements from 2 designs).
3. Implement that design using TDD at the seams described in the testing glossary (NOTE: there might already be enough tests to fully verify everything) see writing tests section.

Lack of coverage:
1. See writing tests section.

Writing tests:
1. Use a subagent to determine what tests would actually add value. (Do not tell this subagent about what specific line needs coverage! Just what function or module we're looking at.)
2. Implement those tests.
