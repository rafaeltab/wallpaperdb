---
name: pr
description: "Use when writing a PR body."
metadata:
  credits:
    skill: show-me
    author: Dex Horthy
    organisation: Humanlayer
    url: "https://github.com/humanlayer/skills/blob/main/plugins/show-me/skills/show-me/SKILL.md"
---

Use this template for writing the PR body:

```markdown
## Summary

<diagram, diff-sketch, or tree>

## Evidence

- **Before:** <screenshot/output/failing test run>
  **After:** <screenshot/output/passing test run>

## Merge Danger

**Door:** <one-way or two-way>

<optional: description>

**Blast Radius:** <one-word description>

<optional: potential ramifications of merge>
```

## Closing issues

When creating or updating a PR body, put a separate `Closes #123` line in the Summary for each issue the PR fully resolves. For an issue in another repository, use `Closes owner/repository#123`. Repeat the keyword for every issue. Write these as ordinary body text outside code fences, rather than only in the title, comments, or commits. Use `Refs #123` for related issues or partial work that should remain open.

Check the PR's base against the repository's default branch. GitHub applies closing keywords only to PRs targeting that branch. For stacked PRs or other bases, carry the closing references into the PR that delivers the completed work to the default branch. Report that merging an intermediate PR will leave the issues open; keep the intended base.

After publishing or editing the body, verify that GitHub's `closingIssuesReferences` exactly matches the intended issue set for a PR targeting the default branch. Compare canonical repository identities and issue numbers. Correct missing or unintended closing references and verify again before claiming completion; report any mismatch that remains unresolved.

See [GitHub's issue-linking rules](https://docs.github.com/en/issues/tracking-your-work-with-issues/using-issues/linking-a-pull-request-to-an-issue).

## Sections

Use the repository's glossary terms and keep the body brief.

**Summary.** Show the smallest diagram, tree or diff that explains the change. Use pseudocode for algorithms, a call tree for execution order, a component tree for UI ownership, a file tree for layout, or Mermaid for interactions. Choose a diff when the existing structure provides context. Show a complete block when omissions would obscure order or ownership, or a reader needs to copy it. Put each visual beside the text it explains.

**Evidence.** Show what happened before and after the change. For visible changes, use screenshots when available. For executable changes, identify the test or command and show the observed results.

**Merge Danger.** Describe whether it's a one-way or two-way door. You can walk back through two-way doors, but not one-way doors. A PR that is cheap to roll back is lower risk. Changes that involve destructive actions or hard-to-reverse decisions are one-way doors. Identify the affected callers, surfaces or data and the concrete consequence of a regression.
