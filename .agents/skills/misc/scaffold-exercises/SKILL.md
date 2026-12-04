---
name: scaffold-exercises
description: Create exercise directory structures with sections, problems, solutions, and explainers that pass linting. Use when user wants to scaffold exercises, create exercise stubs, or set up a new course section.
---

# Scaffold exercises

Create `exercises/XX-section-name/XX.YY-exercise-name/` using the plan's order and lower-case, hyphenated names. Give each lesson the requested `problem/`, `solution/` and `explainer/` variants. Default an unspecified stub to `explainer/`. A lesson needs a problem or explainer; the linter also accepts `explainer.1/`.

Give every variant a lowercase `readme.md` with a title and short description. Student work belongs in the problem, reference code in the solution and conceptual material in the explainer. A stub can contain only its readme. A coded variant needs a multiline `main.ts`.

For moves, use `git mv`, renumber the affected lessons and fix links to moved paths. Validate the resulting course with its Make entry point for `pnpm ai-hero-cli internal lint`, or use the course's lint command directly when it has no Make entry point. Fix diagnostics and commit the exercise changes unless the user requested an uncommitted draft.
