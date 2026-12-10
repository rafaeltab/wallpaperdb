# Factory Git and clock adapter

Git worktree rebase and system clock driven adapters for [`@wallpaperdb/factory`](../../apps/factory/README.md). Extracting these adapters isolates Git subprocess execution and clock reads from pure capabilities, persistence, and other external provider adapters so builds and tests remain independently cacheable.

## Capabilities

- **Managed Git rebase**: Observes remote branch heads, pins rebase boundaries against prerequisite heads, replays topic commits in isolated detached worktrees with merge-commit protection, retains resolved commits under Factory refs, and publishes updates with `--force-with-lease`.
- **System clock**: Reads validated non-negative integer epoch timestamps through Factory's `Time` port and maps invalid clock values to `Unavailable`.

## Boundaries and constraints

- Depends internally only on [`@wallpaperdb/factory-capabilities`](../factory-capabilities/README.md) and [`@wallpaperdb/factory-platform`](../factory-platform/README.md), with no dependencies on other Factory adapters, frontend assets, or the service entry point.
- Executes local `git` processes with non-interactive environment flags (`GIT_TERMINAL_PROMPT=0`, `LC_ALL=C`) and removes temporary worktrees on completion or abort.
- See [`@wallpaperdb/factory`](../../apps/factory/README.md) and [`@wallpaperdb/factory-capabilities`](../factory-capabilities/README.md) for the rebase port contract and service-level orchestration.
