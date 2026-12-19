/** The `--help` text: every command and option the CLI documents. */
export const help = `Usage: limit-file-size [check] [options] [patterns...]
       limit-file-size baseline create [--force] [options] [patterns...]

Limits the size of the files in a Git repository. Files already over a limit
are recorded in a baseline and may only shrink.

Commands:
  check                    Check files against their limits (the default).
  baseline create          Record every file over a limit in a new baseline.
    --force                Rewrite an existing baseline from the current files.

File patterns:
  Positional patterns replace the configured files list. For each path the
  last matching pattern decides: a pattern starting with ! excludes it, any
  other pattern includes it. Patterns support *, **, ?, [abc] and {a,b}; they
  match dotfiles and are case-sensitive. Put ! patterns in single quotes in an
  interactive shell, as in '!**/*.json'. Only files Git lists, tracked or
  untracked but not ignored, are checked, and symlinks and submodules never are.

Limits:
  --max-characters <n>     The most Unicode code points a file may hold.
  --max-lines <n>          The most lines a file may hold.
  Set either or both; a file fails when it exceeds either. Rules in a config
  file can give different patterns different limits.

Scopes (check only; choose one):
  --all                    Check every selected file (the default).
  --staged                 Check the staged contents of staged files.
  --since [ref]            Check files changed since the merge base with ref,
                           by default origin/$GITHUB_BASE_REF.

Baseline:
  --write                  Tighten the baseline: lower entries to current sizes
                           and remove entries the limits now cover. With
                           --staged it also stages the baseline.
  --baseline-file <path>   The baseline, by default .limit-file-size/baseline.json.
  --baseline-format <name> pretty (the default) or compact.

Selection:
  --include-ignored        Also check files Git ignores (the full scope only).
  --ignore-invalid-paths   Skip paths that aren't valid UTF-8, with a warning.
  --root <dir>             The directory paths and the baseline are relative to.

Configuration:
  -c, --config <file>      Read this config file.
  --no-config              Read no config file.
  Without either, the nearest
  limit-file-size.config.{ts,mts,cts,js,mjs,cjs,json,jsonc} found searching
  upward from the working directory is read. Flags override its values.

Output:
  --reporter <name>        pretty (the default) groups violations and ends with
                           a summary; text prints one line per violation with
                           no colour; json and json-pretty print the result
                           object, the only stable format.
  -q, --quiet              Show only violations.
  -h, --help               Show this help.
  -v, --version            Show the version.
  Colour follows FORCE_COLOR, then NO_COLOR, then whether output is a terminal.

Exit codes:
  0  No violations.
  1  A file is over its limit or its baseline.
  2  A usage, configuration, Git or baseline-format error.

Examples:
  One-off check:  limit-file-size --max-lines 500 'src/**' '!**/*.test.ts'
  Adoption:       limit-file-size baseline create --max-characters 20000
  Pre-commit:     limit-file-size --staged --write
  CI:             limit-file-size --all
                  limit-file-size --since origin/main
`;
