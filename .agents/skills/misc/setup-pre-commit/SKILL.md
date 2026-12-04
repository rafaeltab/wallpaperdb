---
name: setup-pre-commit
description: Set up Husky pre-commit hooks with lint-staged (Prettier), type checking, and tests in the current repo. Use when user wants to add pre-commit hooks, set up Husky, configure lint-staged, or add commit-time formatting/typechecking/testing.
---

# Set up pre-commit hooks

Check for `package-lock.json` (npm), `pnpm-lock.yaml` (pnpm), `yarn.lock` (yarn), `bun.lockb` (bun). Use whichever is present. Default to npm if unclear.

Add Husky, lint-staged and Prettier as development dependencies. Initialize Husky with `npx husky init` and preserve existing setup in the prepare script. Keep the executable pre-commit hook in `.husky/pre-commit` (Husky v9+ needs no shebang).

```
npx lint-staged
npm run typecheck
npm run test
```

**Adapt**: Replace `npm` with detected package manager. If repo has no `typecheck` or `test` script in package.json, omit those lines and tell the user.

In `.lintstagedrc`, configure `"*": "prettier --ignore-unknown --write"` to format staged files.

Create `.prettierrc` with these defaults only if no Prettier configuration exists:

```json
{
  "useTabs": false,
  "tabWidth": 2,
  "printWidth": 80,
  "singleQuote": false,
  "trailingComma": "es5",
  "semi": true,
  "arrowParens": "always"
}
```

Run `npx lint-staged` to verify the configuration. Stage only the setup files and commit with message `Add pre-commit hooks (husky + lint-staged + prettier)`. The commit exercises the new hook.
