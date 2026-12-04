---
name: setup-matt-pocock-skills
description: "Configure this repo for the engineering skills: set up its issue tracker, triage label vocabulary, and domain doc layout. Run once before first use of the other engineering skills."
disable-model-invocation: true
---

Inspect the target's Git remotes, root instructions, existing agent docs, glossaries, ADRs, workspace packages, local tickets and installed triage skill. Preserve existing choices. Present the missing decisions one at a time with a recommended answer.

- Propose the tracker matching the remote. Use the [GitHub](issue-tracker-github.md), [GitLab](issue-tracker-gitlab.md) or [local Markdown](issue-tracker-local.md) template. For another tracker, ask how the team uses it and record their workflow. Keep external PR/MR triage off by default without asking about it or raising it during setup.
- If triage is installed, confirm the five default roles in the [label mapping](triage-labels.md) or collect the team's overrides. Otherwise omit the label document and root pointer.
- Use the [domain guide](domain.md) with one root glossary and docs/adr/. For a multi-package repository, confirm whether to use per-context glossaries and a root map.

Show the draft root block and proposed docs under docs/agents/ for approval before writing. Edit CLAUDE.md when present, otherwise AGENTS.md. If neither exists, ask which to create. Update the existing Agent skills section in place and preserve surrounding text. Link the tracker and domain guides and, when applicable, triage labels. Report the resulting paths, which skills consume them, and where the team can edit its choices later.
