---
name: boat
description: Run WallpaperDB checks, the application stack, E2E and mutation tests in a boat.dev sandbox instead of on this host.
disable-model-invocation: true
---

# Boat sandbox

A boat.dev sandbox is a disposable VM with its own Docker host, so the Docker queue lock never waits there. If `boat status` reports `signed out` or `boat` is missing, follow the [setup](references/setup.md) first.

Use it for resource-expensive tasks, for example `make ci`, `make test-integration`, `make test-e2e`, `make test-mutation`, `make docker-run` and coverage.

## Green path

1. `make boat-start`, in the background. It creates this worktree's sandbox, or reuses the one recorded in `.boat/default`. It then copies your secrets, mirrors the checkout and runs `make install`.
2. `make boat-run ARGS='<command>'`, for example `ARGS='make ci'`. Write plain shell: `$var`, not `$$var`. Each run first mirrors your local changes, including deletions and uncommitted edits. Only Make targets select the project's tools there, so prefer `make run` over calling `pnpm` directly.
3. `make boat-stop` when you are done.

The sandbox stops after `BOAT_HOURS` (default 2), even if you never come back. Commands do not extend that time; running `make boat-start` again resets it.

## Commands

- Checks: `make boat-run ARGS='make ci'`.
- Mutation testing: `make boat-run ARGS='make test-mutation PACKAGE=<service>'`.
- E2E: `make boat-run ARGS='make test-e2e'`. It needs the sandbox's ports free, so stop the application stack first.
- Application: `make boat-run ARGS='make infra-start apps-start'`. Then run `make boat-forward` in the background and open the URL it prints in the preview browser.

To run more than one sandbox for a worktree, add `BOAT=<name>` to every target. They share the worktree's ports, so forward one at a time.

## CPU and memory usage

Stopped sandboxes stay in the [boat dashboard](https://boat.dev/dashboard?tab=sandboxes). boat keeps their CPU and memory samples for 7 days. `boat delete <id>` erases the samples, so don't use it to clean up.
