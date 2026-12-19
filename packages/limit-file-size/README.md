# limit-file-size

This workspace limits the size of files in a Git repository, so files stay small enough for a person or an agent to read at once. It implements the [file-size ratchet spec](https://github.com/rafaeltab/wallpaperdb/issues/1228), and is written to be published for other repositories later.

## Core capabilities

- Checks every file Git lists (tracked and untracked, and ignored only when asked) against a character limit, a line limit, or both, from the `limit-file-size` command or the `check` function.
- Selects files with an ordered list of glob patterns: the last matching pattern decides, and `!` patterns exclude.
- Counts on raw bytes, so results don't depend on the machine: a character is a byte that isn't a UTF-8 continuation byte, and a line is a newline byte, plus one for a final line without a newline.
- Never measures symlinks or submodules, so nothing outside the root is counted.
- Prints a readable summary or a JSON result. The JSON matches what `check` returns, and `check` never prints or exits.

## Constraints

It runs from TypeScript source with Node's type stripping, so it needs no build and uses only erasable syntax. Git is its only external dependency, and it depends on no other workspace at runtime.
