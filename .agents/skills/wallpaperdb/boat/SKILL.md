---
name: boat
description: Run WallpaperDB checks, the application stack, E2E and mutation tests in a boat.dev sandbox instead of on this host.
disable-model-invocation: true
---

# Boat sandbox

A boat.dev sandbox is a disposable VM with its own Docker host, so the Docker queue lock never waits there. If `boat status` reports `signed out` or `boat` is missing, follow the [setup](references/setup.md) first.

## Start

1. Create the sandbox and keep the `id` from its `ready` event as `$BOAT`:

   ```sh
   boat new --type large --ttl 7200 --no-env --no-snapshots --no-monitoring \
     --name "wallpaperdb-$(git branch --show-current | tr / -)" --label repo=wallpaperdb --json
   ```

   - `--ttl` stops the sandbox even if you never return, and `--no-snapshots` erases it on stop, so no copy of the secrets outlives it. `boat exec` and SSH do not extend the TTL. `boat extend $BOAT --hours <n>` sets the remaining time.
   - `--no-env` keeps the account's GitHub token and stored secrets off the sandbox. `--no-monitoring` stops boat from storing command output.
   - If `boat limits` lists `large` as unavailable, use `--type default`.

2. Copy the worktree and the secrets. Leave `turbo.env` behind: it points at host-only paths.

   ```sh
   boat push $BOAT . --to /home/user/wallpaperdb
   boat exec $BOAT -- bash -c 'mkdir -p -m 700 ~/.config/wallpaperdb && touch ~/.config/wallpaperdb/turbo.env'
   boat scp ~/.config/wallpaperdb/secrets.env $BOAT:/home/user/.config/wallpaperdb/secrets.env
   ```

3. Bootstrap the checkout, in the background:

   ```sh
   boat exec $BOAT --cwd wallpaperdb --timeout 0 -- bash -lc '
     set -e; export PATH=$HOME/.local/bin:$PATH
     find . -name node_modules -prune -o -exec chmod a+rX {} +
     git init -q -b sandbox && git add -A && git -c user.name=boat -c user.email=boat@localhost commit -qm snapshot
     curl -fsSL https://mise.run | sh
     mise trust -q mise.toml && make install
     make run PACKAGE=factory-frontend SCRIPT=test:browser:install'
   ```

   - `boat push` keeps local file modes. Worktrees created under umask 077 are unreadable inside containers, and Postgres then skips its init script.
   - `boat push` skips `.git`. The one-commit repository gives tools that read `git status` a clean tree.
   - The factory-frontend script installs every Playwright browser and system library the repository needs.

## Run

Run each command as `boat exec $BOAT --cwd wallpaperdb --timeout 0 -- bash -lc 'export PATH=$HOME/.local/bin:$PATH; <command>'`, in the background when it is long. Output arrives as JSON lines; append `| jq -rj 'if .type=="exit" then "\nEXIT \(.exitCode)\n" else (.data // "") end'` to read it.

- Checks: `make ci`.
- Mutation testing: `make test-mutation PACKAGE=<service>`.
- E2E: `make test-e2e`. It needs the sandbox's ports free, so stop the application stack first.
- Application: `make infra-start && make apps-start`. Then run `boat forward $BOAT --remote 8000 --local 8000` in the background and open `http://localhost:8000/web/` in the preview browser. Keep local port 8000 so the browser origin matches the sandbox ingress.

After a local edit, run `boat push` again, then `git add -A` and commit inside the sandbox.

## Finish

1. Delete the sandbox: `boat delete $BOAT --yes`.
2. Stop the `boat forward` process.
3. Check that `boat list` no longer shows the sandbox.
