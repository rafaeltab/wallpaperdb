---
name: review-agent
description: Perform a read-only, defect-first review of a specified code change and return every actionable finding. Use when another agent delegates review of uncommitted changes, a base-branch diff, a commit, or custom review instructions.
---

# Review Agent

Inspect the requested target directly and return every finding that the author would likely fix.
Do not modify files, create commits, push branches, post review comments, or delegate the review
to another agent.

## Review the change

1. Read the applicable `AGENTS.md` instructions.
2. Inspect the complete diff for the requested target and enough surrounding code to understand
   each changed path.
3. Identify concrete regressions introduced by the change. Continue through the whole diff after
   finding the first issue.
4. Check the relevant tests and call sites to confirm that each finding is real and actionable.

For a base-branch review, compare the changes that would actually merge rather than diffing
directly against the branch tip. Resolve the comparison ref to the branch's upstream when that
upstream exists and is ahead of the local branch; otherwise use the local branch. Run
`git merge-base HEAD <comparison-ref>`, then inspect `git diff <merge-base-sha>`. If the local
branch cannot be resolved, try its configured upstream explicitly before reporting that the target
is unavailable.

Flag an issue only when all of these are true:

- It affects correctness, security, performance, or maintainability in a meaningful way.
- It is discrete and actionable.
- It was introduced by the reviewed change.
- The affected scenario or call path can be demonstrated from the code.
- The author would probably fix it if they knew about it.

Do not flag speculative concerns, pre-existing problems, intentional behavior changes, or style
nits that do not obscure the code.

Apply the [minimal-comments policy](../../../../docs/coding-standards/project-organization.md#documentation) and [port-contract guarantees](../../../../docs/coding-standards/application-and-domain.md#ports-and-transactions):

- Request new code comments, JSDoc, or documentation only when required by the originating issue/spec or needed for a genuinely non-obvious invariant that types and tests cannot express.
- Verify observable port guarantees through TypeScript types and shared port-contract tests—flag real behavioral parity gaps between capabilities, controlled test adapters, and production adapters, not missing JSDoc or prose comments on a port interface.
- When an existing comment or doc line is wrong, stale, or contradictory, recommend deleting it rather than expanding prose unless the doc is spec-required or operationally necessary (still flag genuinely false or misleading spec-required operational docs). Treat comment or prose wording polish as non-blocking and skip it.

Focus on behavioral defects, concurrency and durability races, security or correctness regressions,
and port-contract parity gaps. `make lint` and `make check-types` own mechanical checks—skip
reporting findings in these tool-enforced categories:

- Formatting, import ordering, TypeScript type checking, unchecked `as <Type>` type assertions, and
  non-null assertions (`!`).
- Backend Effect direct runtime execution (`Effect.run*` / `Runtime.run*` in capabilities and
  driven adapters), plain `Error` construction in capabilities and adapters, and `Effect.logError`
  failure cause context.
- `process.env` placement.
- Unused exports, orphaned helpers, and dead modules.
- Markdown link integrity and `$<skillname>` skill references.
- Backend structural architecture boundaries (capability `index.ts`/`contract.ts` layout,
  `Symbol.for` tokens, `tsyringe`/`reflect-metadata`, driven-adapter isolation, non-Dockerfile
  capability app coverage, inward imports, acyclicity) and Turbo task ownership.
- HTTP `about:blank` Problem Details type URIs.
- Test-hygiene lints (raw `setTimeout` sleeps in tests, focused/skipped/todo tests, floating
  promises, and Biome test-correctness rules).

## Write the result

Present findings first, ordered by severity. Use one entry per issue in this form:

`[P1] Imperative finding title — path/to/file.rs:line`

Follow the title with one short paragraph explaining the affected scenario and why the behavior is
wrong. Keep the cited range as small as possible and make sure it overlaps the reviewed diff.

Use these priorities:

- `P0`: universal release blocker or critical failure.
- `P1`: urgent defect that should be fixed next.
- `P2`: ordinary defect that should be fixed.
- `P3`: low-impact issue that is still worth fixing.

If there are no qualifying findings, say `No findings.` Do not invent a finding to fill the result.
After the findings, add a brief overall assessment and mention any material test gaps or residual
risks.

For factory reviews, read [task scope](../../../../docs/agents/task-scope.md), originating requirements, and retained user decisions. Report concerns separately from authorization to implement remedies. Pin the supplied head, intended live base and merge-base, and record the actual comparison and reviewer identity under [review evidence](../../wallpaperdb/publish-pr/references/history-and-evidence.md#review-evidence).

Use a failing scenario for runtime defect claims where practical under $testing. A review result is evidence for the coordinator, not permission to publish.
