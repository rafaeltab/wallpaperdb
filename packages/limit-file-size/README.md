# limit-file-size

This workspace limits the size of files in a Git repository, so files stay small enough for a person or an agent to read at once. It implements the [file-size ratchet spec](https://github.com/rafaeltab/wallpaperdb/issues/1228).

## Core capabilities

- Fails when a selected file is over its character or line limit, from the `limit-file-size` command or the `check` function.
- Lets files that are already too large stay, through a baseline that only shrinks: a recorded file may not grow, and its entry tightens as it shrinks.
- Checks every file, only the staged contents, or only the files changed since a ref, so the same check fits a pre-commit hook and CI.
- Gives the same counts on every machine, and never measures anything outside the repository.
- Reports a readable summary or a JSON result.

## Constraints

It runs from TypeScript source with Node's type stripping, so it needs no build and uses only erasable syntax. Git is its only external dependency, and it depends on no other workspace at runtime.
