#!/bin/sh
set -eu

startup_dir=${ZDOTDIR:-$HOME}
startup_file=$startup_dir/.zshenv
marker='# WallpaperDB mise environment for T3 worktrees'

if [ -f "$startup_file" ] && grep -Fqx -- "$marker" "$startup_file"; then
  printf 'WallpaperDB mise environment is already set up in %s\n' "$startup_file"
  exit 0
fi

umask 077
mkdir -p -- "$startup_dir"
{
  printf '\n%s\n' "$marker"
  cat <<'EOF'
case "$PWD" in
  "$HOME"/.t3/worktrees/wallpaperdb/*)
    wallpaperdb_mise=$(command -v mise || printf '%s\n' "$HOME/.local/bin/mise")
    if [ -x "$wallpaperdb_mise" ] &&
       wallpaperdb_mise_env=$("$wallpaperdb_mise" env -s zsh); then
      eval "$wallpaperdb_mise_env"
    fi
    unset wallpaperdb_mise wallpaperdb_mise_env
    ;;
esac
# End WallpaperDB mise environment
EOF
} >> "$startup_file"
printf 'Installed the WallpaperDB mise environment in %s\n' "$startup_file"
