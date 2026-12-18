# Issue tracker: GitHub

Use the [`gh` CLI](https://cli.github.com/manual/gh_issue) for every operation.

## Conventions

- To publish to the issue tracker, create a GitHub issue.
- To fetch a ticket, read its body, comments, and labels.
- To reopen an issue, comment on why the problem came back.
- Give every issue that tracks a flaky test the `flaky` label.

## Claiming an issue

Before planning or implementing an issue, assign it to yourself with `gh issue edit <issue> --add-assignee @me`, keeping existing assignees.

## Project lifecycle

Issues are tracked in [WallpaperDB, project 7](https://github.com/users/rafaeltab/projects/7). Always pass `--owner rafaeltab`; your agent account may be a different user.

| Status | Meaning |
| --- | --- |
| `Backlog` | Needs refinement |
| `Todo` | Ready for planning with an agent |
| `Planning` | Planning is underway |
| `Planned` | Has an agreed plan; can start once dependencies allow |
| `In Progress` | Work is underway; its PR, if any, is a draft |
| `In Review` | Its PR is ready to merge once a human approves |
| `Done` | Landed on the default branch |
| `Cancelled` | Will not be picked up |

### Planning

- Use $grilling when planning needs human decisions. For an existing issue, claim it and set `Planning` when grilling starts. Set `Planned` once the agreed plan is in the issue.
- Triage can finish planning without grilling when evidence, scope, and testable acceptance criteria already bound the work. Record that in the issue and set `Planned`.
- Work that still needs planning stays `Todo`.
- $to-spec and $to-tickets publish specs and tickets as `Planned`.

### Work

1. If the issue is closed, reopen it only if the user wants that work resumed. Ask if unclear. Talking about past work doesn't change its state or status.
2. Implementation starts at `In Progress`, even for an issue in `Backlog` or `Todo` that the user asked you to do. Check that its blockers are ready first.
3. A PR stays a draft, and its issue `In Progress`, while work on it continues. Once its CI passes and only a human approval stands between it and merging, mark it ready and move the issue to `In Review`. If new work starts on the PR, convert it back to a draft and move the issue back to `In Progress`.

A PR's issue is the one its body closes or, for a stack PR, the one its body names. Ask if that's unclear. Update only that issue. In a stack, update each ticket as its own work starts and reaches review, and leave the others alone.

### Setting status

```sh
gh project item-edit 7 --owner rafaeltab --url "$ISSUE_URL" --field Status --value 'In Progress'
```

Use the status names exactly as in the table. A new issue or sub-issue joins the project automatically, but not instantly. If it's still missing from `gh issue view --json projectItems`, add it with `gh project item-add 7 --owner rafaeltab --url "$ISSUE_URL"`.

### Finishing

- Don't set `Done`. When the PR lands, closing the issue sets it. Setting `Done` yourself closes the issue early.
- Closing keywords only link a PR that targets the default branch. In a stack, a PR's issue links once its PR is retargeted there.
- Cancel an issue only on an explicit decision: close it as `not planned`.

## Relationships

- Use GitHub sub-issues for parent and child issues, and native issue dependencies for blockers.
- A ticket is ready when every blocker is closed. Inside a stack, a blocker already on the trunk also counts as ready.
- Close a parent spec only after every ticket has landed.
