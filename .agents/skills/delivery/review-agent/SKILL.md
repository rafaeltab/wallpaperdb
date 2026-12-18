---
name: review-agent
description: Review a code change read-only for defects and return every actionable finding. Use when another agent delegates a defect review of a diff, a commit, or uncommitted changes.
---

# Review Agent

Return every defect in the change that the author would fix if they knew about it. Don't modify files, commit, push, post comments, or delegate the review.

## Review the change

1. Read the complete diff and enough surrounding code to understand each changed path. Against a branch, review what would merge: `git diff <base>...HEAD`.
2. Find concrete defects the change introduces. Keep going through the whole diff after the first one.
3. Check the relevant tests and call sites to confirm each finding is real.

Flag an issue only when all of these are true:

- It affects correctness, security, performance, or maintainability in a meaningful way.
- It is discrete and actionable.
- The reviewed change introduced it.
- You can show the affected scenario or call path from the code.
- The author would probably fix it if they knew about it.

Don't flag speculative concerns, pre-existing problems, intentional behaviour changes, or style nits.

Focus on behavioral defects, concurrency and durability races, security or correctness regressions,
and port-contract parity gaps. Skip the mechanical categories listed in the
[tool-enforced boundary](../../wallpaperdb/review-loop/references/tool-enforced-boundary.md).

## Write the result

List findings first, most severe first, one per issue:

`[P1] Imperative finding title — path/to/file.ts:line`

Follow each title with one short paragraph on the affected scenario and why the behaviour is wrong. Cite the smallest range that overlaps the diff.

Tag each finding `P0` (release blocker), `P1` (must fix before merge), `P2` (should fix), or `P3` (minor).

If nothing qualifies, say `No findings.` Don't invent a finding. End with a short overall assessment, including any material test gaps.
