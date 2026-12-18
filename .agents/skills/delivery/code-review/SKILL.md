---
name: code-review
description: Review a diff against the coding standards and against its issue or spec, in two separate subagents. Use to review a branch, a PR, or the changes since a commit.
---

Review the diff between `HEAD` and a fixed point on two axes, each in its own subagent, run in parallel:

- **Standards:** does the code follow the documented coding standards?
- **Spec:** does it do what the issue or spec asked?

A change can pass one axis and fail the other, so report them separately. Don't merge or rerank their findings.

1. Use the fixed point the user or caller gave, such as a commit, branch, or tag. Ask if there is none. Check that it resolves and that `git diff <fixed-point>...HEAD` isn't empty.
2. Find the spec: the requirements the caller gave, or else the issue the commits or PR reference. If you find none, ask the user. If there isn't one, skip the Spec axis.
3. Pick the coding standards that apply to the diff from the [coding guidelines index](../../../../CODING_STANDARDS.md).
4. Brief each subagent with the diff command, the commit list from `git log <fixed-point>..HEAD --oneline`, and:
   - **Standards:** the standards files from step 3, and: "Report every place the diff violates a documented standard. Cite the file and rule; drop any finding you can't cite."
   - **Spec:** the spec, and: "Report requirements that are missing, partial, or implemented wrongly, and behaviour the spec didn't ask for. Check that each requirement has a test, and that the tests follow $testing. Quote the spec line for each finding."
   - **Both:** the [tool-enforced boundary](../review-loop/references/tool-enforced-boundary.md), and: "Skip the categories it lists; tooling owns them. Tag each finding `P0` (release blocker), `P1` (must fix before merge), `P2` (should fix), or `P3` (minor). Flag comments and docs the task didn't need, following $writing-documentation, and never propose documentation as a fix. Keep the report under 400 words."
5. Report each axis under `## Standards` and `## Spec`, as its subagent wrote it. End with the number of findings and the worst finding for each axis.
