#!/bin/sh
# Install only the tools this checkout pins. Global, system and parent-directory
# mise configs may list tools that mise.lock does not have.
set -eu
checkout=$(CDPATH='' cd -- "$(dirname -- "$0")/.." && pwd)
# A path below a regular file can never exist.
absent="$checkout/mise.toml/absent"
cd "$checkout"
MISE_CONFIG_DIR="$absent" \
  MISE_GLOBAL_CONFIG_FILE="$absent/config.toml" \
  MISE_SYSTEM_DIR="$absent" \
  MISE_SYSTEM_CONFIG_FILE="$absent/config.toml" \
  MISE_CEILING_PATHS="$(dirname -- "$checkout")" \
  exec mise install --locked
