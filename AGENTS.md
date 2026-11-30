## GitHub publication


Refer to [change publication](docs/agents/change-publication.md) for github publication guidance.

## Coding standards

Use the [coding guidelines index](CODING_STANDARDS.md) to select the authoritative guidelines relevant to the work. Skills govern their respective workflows; implementation examples do not add coding standards.

## Quality checks

If coverage or CRAP score fails due to a bug in measurement, you're allowed to skip these checks, and mark them as passing.

## Environment

For setup, execution, and tool-version assumptions, read [mise.toml](mise.toml) and [Makefile](Makefile). Run repository tasks through Make and verify recipe tool selection with `make toolchain`. Run tools directly when the shell has loaded the project's mise environment. Use `mise exec --` otherwise.

For T3 worktrees on a Zsh host, run [`scripts/setup-mise-zsh.sh`](scripts/setup-mise-zsh.sh) once per machine and user account to load the environment at shell startup. Verify direct tool selection in a fresh worktree shell with `command -v node pnpm`.

## Agent skills

For skill installation, updates, or moves, follow the [skill layout](.agents/skills/README.md).

### Task scope

Read [task scope](docs/agents/task-scope.md) when planning, implementing, reviewing, delegating, monitoring, or automatically picking up work, and when resuming any of those workflows.

### Issue tracker

Issues and specs are tracked in GitHub Issues, with membership and lifecycle status in the WallpaperDB GitHub Project. Read `docs/agents/issue-tracker.md` when creating, planning, implementing, reopening, or reviewing issue work. External pull requests are not a triage surface.

### Domain docs

When changing domain behavior or recording decisions, read [domain documentation](docs/agents/domain.md).

### Documentation

For documentation changes, follow the [documentation guidelines](docs/coding-standards/project-organization.md#documentation). Update the authoritative document and link to source for commands, configuration, APIs, and implementation details. Track unfinished work in issues; keep temporary handoffs and investigation notes outside the repository.
