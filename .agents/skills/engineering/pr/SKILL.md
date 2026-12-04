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

Skip all preambles and keep prose brief. Use the user's domain language from `GLOSSARY.md`.

### Summary

Use the smallest diagram, focused diff, tree or pseudocode example that explains the change. Place it next to the behavior it illustrates.

### Evidence

Concrete evidence that the change works. Show a before and after.

Screenshots are S-tier - when the environment is set up for it and the change is visual.

Execution-based evidence is A-tier. Test results, console output. Show the exact test that now fails and passes, using pseudocode.

### Merge Danger

Describe whether it's a one-way or two-way door. You can walk back through two-way doors, but not one-way doors. A PR that is cheap to roll back is lower risk. Changes that involve destructive actions or hard-to-reverse decisions are one-way doors.

The blast radius is the potential impact or scope of the changes introduced by this PR. Consider all possibilities. Examples are layout shift, breakages for consumers, mobile responsiveness, etc.
