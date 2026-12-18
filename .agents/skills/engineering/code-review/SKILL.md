---
name: code-review
description: "Review the changes since a fixed point (commit, branch, tag, or merge-base) along two axes: Standards (does the code follow this repo's documented coding standards?) and Spec (does the code match what the originating issue/spec asked for?). Runs required reviews in separate sub-agents and reports both axes side by side. Use when the user wants to review a branch, a PR, work-in-progress changes, or asks to \"review since X\"."
---

Two-axis review of the diff between `HEAD` and a fixed point the user supplies:

- **Standards**: does the code conform to this repo's documented coding standards?
- **Spec**: does the code faithfully implement the originating issue / spec?

Each axis requiring fresh review runs in a separate sub-agent. When both are needed, run them in parallel, then aggregate their findings alongside any retained evidence.

Apply [task scope](../../../../docs/agents/task-scope.md) when preparing both sub-agent briefs and interpreting their findings. Include the agreed scope, relevant user decisions, and pending proposals in each brief, including repeated rounds.

The issue tracker should have been provided to you.

## Process

### 1. Pin the fixed point

Whatever the user said is the fixed point (a commit SHA, branch name, tag, `main`, `HEAD~5`, etc.). If they didn't specify one, ask for it.

Capture the diff command once: `git diff <fixed-point>...HEAD` (three-dot, so the comparison is against the merge-base). Also note the list of commits via `git log <fixed-point>..HEAD --oneline`.

Record each axis's comparison and result. For reviewed-work or base-branch changes, assess earlier reviews before dispatching reviewers. Carry forward equivalent evidence with its original provenance; run the affected axes on material or unresolved changes and their interactions. A first review still runs both axes below.

Before going further, confirm the fixed point resolves (`git rev-parse <fixed-point>`) and the diff is non-empty. A bad ref or empty diff should fail here, not inside two parallel sub-agents.

### 2. Identify the spec source

Use originating requirements supplied by the invoking workflow or established in the current conversation as the spec source. Follow their issue or document references for supporting context.

If requirements are not already available, look for the originating spec in this order:

1. Issue references in the commit messages (`#123`, `Closes #45`, GitLab `!67`, etc.), fetched via the workflow in `docs/agents/issue-tracker.md`.
2. A path the user passed as an argument.
3. A spec file under `docs/`, `specs/`, or `.scratch/` matching the branch name or feature.
4. If nothing is found, ask the user where the spec is. If they say there isn't one, the **Spec** sub-agent will skip and report "no spec available".

When production behavior, tests, or test helpers change, gather the full affected public implementation, owning test suites, helpers, port contracts, and originating issue comments. Follow references to surrounding tests before claiming coverage is absent. Gather this context directly from the repository and issue tracker; the user does not need to assemble a review packet. Give the relevant paths and requirements to both sub-agents.

### 3. Identify the standards sources

Use the repository root's [coding guidelines index](../../../../CODING_STANDARDS.md) to select all guidelines applicable to the changes under review. Follow contextual links when the change touches their stated scope. Skills and contribution guides govern their respective workflows; existing implementation examples and historical plans do not add coding standards.

For defect-fixing diffs, include [defect verification](../../wallpaperdb/testing/SKILL.md#verify-defect-fixes) in the workflow sources supplied to both reviewers.

### 4. Dispatch axes requiring fresh review

Use the applicability decisions from step 1. Spawn one sub-agent per axis requiring fresh review, in parallel when both are needed. On repeated reviews, skip axes whose retained evidence applies. If neither needs fresh review, proceed to step 5 with the retained evidence.

**Standards sub-agent prompt** should include:

- The full diff command and commit list.
- The list of standards-source files you found in step 3.
- The brief: "Report every place the diff violates a documented standard. Cite the standard's file and rule for each finding; drop any finding you can't cite. Skip anything tooling enforces. Under 400 words."

**Spec sub-agent prompt** should include:

- The diff command and commit list.
- The path or fetched contents of the spec.
- The brief: "Report: (a) requirements the spec asked for that are missing or partial; (b) behaviour in the diff that wasn't asked for (scope creep); (c) requirements that look implemented but where the implementation looks wrong. Quote the spec line for each finding. Under 400 words."

- For affected behavior, also assess the owning tests against the shared and subject-specific testing principles. For a test-quality finding, cite its assertion or missing case, the supporting requirement, and a plausible incorrect outcome the suite would accept or an unnecessary implementation dependency. Check surrounding independent encode/decode cases before criticizing a round trip. Distinguish explicit stability, idempotency, and input-preservation comparisons from circular expectations. Source text, serialized output and interactions may themselves be public contracts. Report supported defects and unresolved evidence gaps separately; a clean result is valid, and numerical readability limits or a finding quota are not review goals.

If the spec is missing, skip the Spec sub-agent and note this in the final report.

**Include in both sub-agent prompts** (applying the [minimal-comments policy](../../../../docs/coding-standards/project-organization.md#documentation) and [port-contract guarantees](../../../../docs/coding-standards/application-and-domain.md#ports-and-transactions)):

- **Priority**: Tag each finding `P0` (release blocker), `P1` (must fix before merge), `P2` (should fix), or `P3` (minor).

- **Comments and docs**: Follow $writing-documentation. Flag documentation, comments, or JSDoc the diff adds that the task didn't ask for and no changed line made necessary; recommend removing it. Flag prose that describes how the code works. Fix a wrong or stale doc line by correcting or deleting that line. Never propose new documentation as the fix for a finding. Skip wording polish.
- **Port contracts**: Verify observable port guarantees through TypeScript types and shared port-contract tests—flag real behavioral parity gaps between capabilities, controlled test adapters, and production adapters, not missing JSDoc or prose comments on a port interface.

### 5. Aggregate

Report both axes under `## Standards` and `## Spec` headings. For a newly reviewed axis, present its report verbatim or lightly cleaned. For a skipped axis, identify the retained result, actual reviewed comparison, and applicability assessment for the current comparison; summarize its outcome without claiming a new review. Mark a missing-spec axis as skipped. Do **not** merge or rerank findings, because the two axes are deliberately separate (see _Why two axes_).

End with a one-line summary: total findings per axis, and the worst issue _within each axis_ (if any). Don't pick a single winner across axes: that's the reranking the separation exists to prevent.

## Why two axes

A change can pass one axis and fail the other:

- Code that follows every standard but implements the wrong thing → **Standards pass, Spec fail.**
- Code that does exactly what the issue asked but breaks the project's conventions → **Spec pass, Standards fail.**

Reporting them separately stops one axis from masking the other.
