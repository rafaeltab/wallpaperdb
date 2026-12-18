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

Put a `Closes #123` line in the Summary for each issue the PR fully resolves, and `Refs #123` for related issues that should stay open.

## Sections

Use the repository's glossary terms and keep the body brief.

**Summary.** Show the smallest diagram, tree or diff that explains the change. Use pseudocode for algorithms, a call tree for execution order, a component tree for UI ownership, a file tree for layout, or Mermaid for interactions. Choose a diff when the existing structure provides context. Show a complete block when omissions would obscure order or ownership, or a reader needs to copy it. Put each visual beside the text it explains.

**Evidence.** Show what happened before and after the change. For visible changes, use screenshots when available. For executable changes, identify the test or command and show the observed results.

**Merge Danger.** Describe whether it's a one-way or two-way door. You can walk back through two-way doors, but not one-way doors. Changes that involve destructive actions or hard-to-reverse decisions are one-way doors. Identify the affected callers, surfaces or data and the concrete consequence of a regression.
