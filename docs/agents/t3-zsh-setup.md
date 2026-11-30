# T3 Zsh setup

From the main WallpaperDB checkout, review `mise.toml` and run `mise trust` to trust its configuration. Mise normally shares that trust with linked Git worktrees. If you enable mise's paranoid mode, trust each worktree's config separately.

Run [`./scripts/setup-mise-zsh.sh`](../../scripts/setup-mise-zsh.sh) once per user account on the machine hosting the agent. The installer also updates an existing entry. The entry loads mise when Zsh starts inside a WallpaperDB worktree under `~/.t3/worktrees/wallpaperdb/`.

In a fresh worktree shell, run `command -v node pnpm` and check that both paths point to mise installations. This catches a host tool that happens to report the same version.
