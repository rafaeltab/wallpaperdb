# Issue tracker: GitHub

Use the [`gh` CLI](https://cli.github.com/manual/gh_issue) for every operation, and infer the repository from the checkout's Git remote.

## Conventions

- To publish to the issue tracker, create a GitHub issue.
- To fetch a ticket, read its body, comments, and labels.
- To reopen an issue, comment on why the problem came back. Then check `gh issue view --json state,url` shows `OPEN` before tracking work on it.
- Report any write or read-back that fails. Never claim a change you haven't read back.

### Flaky-test labels

Every issue that tracks a flaky test gets the `flaky` label, plus any other required labels. Pass `--label flaky` to [gh issue create](https://cli.github.com/manual/gh_issue_create). Check `gh issue view --json labels` shows it before reporting the issue created.

## Claiming an issue

Assign the issue to your authenticated account before planning or implementing it:

1. Run [gh issue edit](https://cli.github.com/manual/gh_issue_edit) `<number-or-url> --add-assignee @me`. Keep existing assignees.
2. Check that [gh issue view](https://cli.github.com/manual/gh_issue_view) `<number-or-url> --json assignees` lists you.

If either step fails, stop and report it.

## Project lifecycle

Issues are tracked in [WallpaperDB, project 7](https://github.com/users/rafaeltab/projects/7). Always pass `--owner rafaeltab`; your agent account may be a different user.

| Status | Meaning |
| --- | --- |
| `Backlog` | Needs refinement |
| `Todo` | Ready for planning with an agent |
| `Planning` | Planning is underway |
| `Planned` | Has an agreed plan; can start once dependencies allow |
| `In Progress` | Implementation or substantive review fixes are underway |
| `In Review` | Published and ready for review |
| `Done` | Landed on the default branch |
| `Canary` | Available to some users |
| `Released` | Available to all users |
| `Cancelled` | Will not be picked up |

### Planning

- Use $grilling when planning needs human decisions. For an existing issue, claim it and set `Planning` when grilling starts. Set `Planned` once the agreed plan is in the issue.
- Triage can finish planning without grilling when evidence, scope, and testable acceptance criteria already bound the work. Record that in the issue and set `Planned`.
- Work that still needs planning stays `Todo`.
- $to-spec and $to-tickets publish specs and tickets as `Planned`.

### Work

1. Before setting `Planning`, `Planned`, `In Progress`, or `In Review`, read the issue's `state`. If it is closed, reopen it under the [conventions](#conventions), but only if the user wants that work resumed. Ask if unclear. Talking about past work doesn't change its state or status.
2. Implementation starts at `In Progress`, even for an issue in `Backlog` or `Todo` that the user asked you to do. Check [dependency readiness](#relationships) first.
3. When the PR is pushed and ready for review, set `In Review`. A draft PR keeps its ticket `In Progress`. Stack tickets reach `In Review` only after the complete-spec review and final checks pass and their PRs are marked ready.
4. Substantive review fixes move the issue back to `In Progress`. Restore `In Review` once the tested fixes are pushed and the PR is ready.

Update only the selected issue. Creating child tickets doesn't change the parent's status. In a stack, update each ticket as its own work starts and reaches review, and leave unstarted siblings alone.

### Selecting issues for PR fixes

1. If the user named an issue, use it.
2. Otherwise, read the PR's `closingIssuesReferences` and body with [gh pr view](https://cli.github.com/manual/gh_pr_view). Closing references are linked tickets. For a stack PR that targets another branch, issues mentioned in the body are candidates too.
3. Read each candidate with [gh issue view](https://cli.github.com/manual/gh_issue_view). Check its repository and full URL, and match its acceptance criteria to the PR diff and the requested fixes.
4. Pick the issue that owns the fixes before editing code or status. If several fit or the references conflict, ask the user, and keep investigating feedback meanwhile.

Record the selected URL in the review or babysitting ledger, and use it for both the `In Progress` and `In Review` changes. On resume, check the selection against the PR's current links and the issue's state, and resolve any change before continuing.

### Setting status

Set `ISSUE_URL` to the selected issue's verified URL, then use [gh project item-edit](https://cli.github.com/manual/gh_project_item-edit) and read the result back:

```sh
gh project item-edit 7 --owner rafaeltab --url "$ISSUE_URL" --field Status --value 'In Progress'
gh issue view "$ISSUE_URL" --json state,projectItems
```

Use the status names exactly as in the table. Verify `In Progress` before editing code and `In Review` before handing work back.

Check project membership with `projectItems` before the first status change, and after creating an issue or linking a sub-issue. Give the auto-add workflow time and read again. If the item is still missing, add it with [gh project item-add](https://cli.github.com/manual/gh_project_item-add) `7 --owner rafaeltab --url "$ISSUE_URL"` and verify before editing fields.

If `gh` rejects the named-field flags, check `gh --version` and `gh project item-edit --help`. Then use the ID-based form, taking project, item, field, and option IDs from [field-list](https://cli.github.com/manual/gh_project_field-list), [item-list](https://cli.github.com/manual/gh_project_item-list), or the [Projects API](https://docs.github.com/en/graphql/reference/projects). Don't guess IDs.

### Automation and terminal states

The project runs these GitHub Projects workflows (not GitHub Actions): `Auto-add to project`, `Auto-add sub-issues to project`, `Item added to project`, `Pull request linked to issue`, `Code changes requested`, `Pull request merged`, `Item closed`, and `Auto-close issue`. The [Projects GraphQL API](https://docs.github.com/en/graphql/reference/projects#projectv2workflow) shows only names and whether each is enabled. Their filters and target statuses are in the project's Workflows settings, so check those when investigating automation.

- Let a workflow run and check its result before setting the same status yourself. Fix a missing intermediate status only after rereading the issue. Never overwrite a later release status.
- Work completes when it lands on the default branch, the linked issue closes, and `Item closed` sets `Done`. Verify closure and status after landing, and report either one missing with the landing evidence. Don't set `Done` early: `Auto-close issue` closes an issue when its status becomes terminal.
- [Closing keywords only link issues when the PR targets the default branch](https://docs.github.com/en/issues/tracking-your-work-with-issues/using-issues/linking-a-pull-request-to-an-issue). In a stack, verify the links as each layer is retargeted to the default branch, and verify closure after it lands.
- After reopening, set the status that fits the resumed work.
- Cancelling needs an explicit decision. Close the issue as `not planned` and verify `Cancelled`.
- Set `Canary` or `Released` only with evidence of that deployment. A merge or approval is not a release.

## Relationships

- Use GitHub sub-issues for parent and child issues, and native issue dependencies for blockers. If either is unavailable, write `Parent: #<number>` or `Blocked by: #<number>` in the issue body.
- A ticket is ready when every blocker is closed.
- Inside a PR stack, an open blocker also counts as ready when:
  - its changes are in an ancestor layer of the same stack,
  - its acceptance criteria, validation, and review have passed, and
  - its PR URL and validated commit are recorded in the blocker issue.
- Keep tickets open until their changes reach the default branch, and verify the landing before closing them. Close a parent spec only after every ticket has landed and the complete spec is validated.
