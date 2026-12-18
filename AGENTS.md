## GitHub publication

Refer to [change publication](docs/agents/change-publication.md) for GitHub publication guidance.

## Coding standards

Use the [coding guidelines index](CODING_STANDARDS.md) to select the authoritative guidelines relevant to the work. Skills govern their respective workflows; implementation examples do not add coding standards.

## Quality checks

If coverage or CRAP score fails due to a bug in measurement, you're allowed to skip these checks, and mark them as passing.

## Environment

Run repository tasks through [Make](Makefile).

## Waiting

Keep each tool call to a few minutes at most. Hand GitHub check waits to T3's PR watch and end the turn. Run long local commands in the background and let the harness wake you when they exit. Wait only through harness tools and wakes, never sleep or poll loops.

## Agent skills

For skill installation, updates, or moves, follow the [skill layout](.agents/skills/README.md) and update the [Claude Code links](docs/agents/claude-code.md).

### Task scope

Read [task scope](docs/agents/task-scope.md) when planning, implementing, reviewing, delegating, monitoring, or automatically picking up work, and when resuming any of those workflows.

### Issue tracker

Issues and specs are tracked in GitHub Issues, with membership and lifecycle status in the WallpaperDB GitHub Project. Read `docs/agents/issue-tracker.md` when creating, planning, implementing, reopening, or reviewing issue work, and when changing a PR for an issue. External pull requests are not a triage surface.

### Domain docs

When changing domain behavior or recording decisions, read [domain documentation](docs/agents/domain.md).

### Documentation

Most changes need no documentation. Edit docs only when the task asks for it or a change makes a line wrong; then fix or delete that line. Don't describe how the code works; the code is the source. Load $writing-documentation before changing any documentation. Track unfinished work in issues. Keep temporary handoffs and investigation notes outside the repository.
