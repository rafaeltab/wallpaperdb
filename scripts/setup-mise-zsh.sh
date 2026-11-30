#!/bin/sh
# Run once per user on the T3 host after running mise trust in the main checkout.
set -eu

startup_dir=${ZDOTDIR:-$HOME}
startup_file=$startup_dir/.zshenv
marker='# WallpaperDB mise environment for T3 worktrees'
end_marker='# End WallpaperDB mise environment'

umask 077
mkdir -p -- "$startup_dir"
if [ -L "$startup_file" ]; then
  startup_file=$(realpath -- "$startup_file")
fi
temporary=$(mktemp "$(dirname -- "$startup_file")/.zshenv.XXXXXX")
trap 'rm -f -- "$temporary"' EXIT
if [ -f "$startup_file" ]; then
  cp -p -- "$startup_file" "$temporary"
fi

write_activation() {
  printf '%s\n' "$marker"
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
EOF
  printf '%s\n' "$end_marker"
}

{
  # Load before an early return and reload after user PATH changes.
  write_activation
  if [ -f "$startup_file" ]; then
    # Remove the block installed by an earlier run, wherever it was placed.
    awk -v start="$marker" -v end="$end_marker" '
      $0 == start && !inside { inside = 1; next }
      $0 == end && inside { inside = 0; next }
      !inside { print }
      END { if (inside) exit 1 }
    ' "$startup_file"
  fi
  write_activation
} > "$temporary"

if cmp -s "$startup_file" "$temporary"; then
  printf 'WallpaperDB mise environment is already set up in %s\n' "$startup_file"
  exit 0
fi
mv -- "$temporary" "$startup_file"
printf 'Installed the WallpaperDB mise environment in %s\n' "$startup_file"
