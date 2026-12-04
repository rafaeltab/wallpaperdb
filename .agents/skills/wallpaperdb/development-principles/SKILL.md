---
name: development-principles
description: "Core development principles for this repository: TDD, incremental changes, documentation, migration strategy, and command execution policy. Use when starting any implementation task, making code changes, refactoring, or running build/test commands."
---

Write a failing behavioral check before implementing each increment. Verify through [the owning test boundary](../testing/SKILL.md#verify-defect-fixes). During migrations, add the replacement alongside the old structure and remove the old one after its callers migrate.

Reserve new Make targets for repository-wide workflows.

Follow the [documentation guidelines](../../../../docs/coding-standards/project-organization.md#documentation). Preserve ADRs and record new decisions in their owning context. Track unfinished work in issues.
