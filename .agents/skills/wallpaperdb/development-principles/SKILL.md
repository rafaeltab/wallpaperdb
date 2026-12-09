---
name: development-principles
description: "Core development principles for this repository: TDD, incremental changes, minimal code comments and documentation, migration strategy, and command execution policy. Use when starting any implementation task, making code changes, refactoring, or running build/test commands."
---

# Development Principles

## Test-First Development (TDD)

For defect fixes, follow [defect verification](../testing/SKILL.md#verify-defect-fixes).

- **Write tests before implementation** — every change must have a corresponding test
- Tests validate the change works; implementation follows the test
- No change is complete without a passing test that covers it

## Incremental Changes

- Make **small, focused changes** — one thing at a time
- Never big-bang refactoring; extract or migrate **one piece at a time**
- Test after each increment before moving to the next

## Documentation

Follow [AGENTS.md](../../../../AGENTS.md#documentation) and the [documentation guidelines](../../../../docs/coding-standards/project-organization.md#documentation).

- **Minimal comments**: Express behavior and [port guarantees](../../../../docs/coding-standards/application-and-domain.md#ports-and-transactions) through types, clear names, and executable tests rather than inline comments or JSDoc. Add a brief comment only when a non-obvious invariant, external limitation, or operational constraint cannot be expressed that way; delete stale, redundant, or contradictory comments instead of expanding prose.
- **Decisions and guides**: Record new system-wide decisions in `docs/adr/` and context-specific decisions beside the context. Preserve existing ADRs. Update the authoritative guide when a workflow or non-obvious constraint changes; code changes do not need a parallel implementation document. Track unfinished work in GitHub issues.

## Migration Strategy

When changing existing structure:

1. Create the new structure **alongside** the old
2. Migrate piece by piece, verifying tests pass after each piece
3. Remove old structure **only** after migration is fully complete

## Command Execution Policy

- **Always use Make** — run `make help` to discover available commands
- **Never use raw `pnpm` or `turbo` commands** directly in terminal
- Use shared targets with `PACKAGE=<workspace>` for workspace tasks.
- Use `make run PACKAGE=<workspace> SCRIPT=<script>` for package-specific scripts.
- Add a Make target only for a new repository-wide workflow:
  1. Edit `Makefile` following existing patterns.
  2. Declare it `.PHONY` and add a `##` description for generated help.
  3. Test with `make <new-command>`.
