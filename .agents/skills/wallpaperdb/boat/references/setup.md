# Boat setup

Do this once per machine. The sign-in is stored in `~/.config/ascii/boat/` and lasts across threads.

Install boat in the global mise config, not the project's: CI and other contributors do not use it.

1. Find the current CLI version. The download redirects to a release tagged `boat-cli-v<version>`:

   ```sh
   curl -sI 'https://boat.dev/api/boat/cli/download?platform=linux-x64&channel=prod' | grep -i '^location'
   ```

2. Install that version. The release repository also publishes unrelated tags, so `latest` does not resolve:

   ```sh
   mise use -g 'github:ariana-dot-dev/agent-server[version_prefix=boat-cli-v,asset_pattern=boat-linux-x64,bin=boat]@<version>'
   mise set -g BOAT_NO_UPDATE=1
   ```

   `BOAT_NO_UPDATE` stops the CLI from replacing itself behind mise.

3. If `command -v boat` finds nothing, link the shim onto the agent's `PATH`: `ln -s ~/.local/share/mise/shims/boat ~/.local/bin/boat`.
4. Start a sign-in with `boat login --json`, or `boat login --google --json` for a Google account. Send the user the `url` and `userCode`. Run its `nextCommand` (`boat onboard --wait --json`) in the background until the user completes it. A new login replaces the pending link, so stop the earlier wait.
5. Check that `boat limits` reports `"canStart":true`. Otherwise the account needs a plan, which only the user can start.
6. To let sandboxes read CI's Turbo remote cache, ask the user for a Vercel token scoped to the team in the `TURBO_TEAM` repository variable. Add `TURBO_TEAM=<team>` and `TURBO_TOKEN=<token>` to `~/.config/wallpaperdb/secrets.env`. Sandboxes never write to the cache. Uncommitted edits under `scripts/` change every task hash, so those runs miss it.
