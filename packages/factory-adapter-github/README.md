# Factory GitHub adapter

GitHub CLI, GraphQL/REST observation, publication, project sync, and repository permission driven adapters for [`@wallpaperdb/factory`](../../apps/factory/README.md). Extracting this adapter isolates GitHub API translation and request budgeting from pure domain capabilities, SQLite stores, and T3 orchestration so changes cache independently.

## Capabilities

- **Issue, PR, and publication verification (`githubIssues`, `readProjectStatus`, `syncedAdmission`)**: Reads issue/PR state, verifies comparison-bound checks and reviews, evaluates landed prerequisites, inspects WallpaperDB Project status, and confirms synced admission evidence.
- **Metadata collection and planning discovery (`githubObservations`, `githubPlanning`, `scheduledStackRegistrations`)**: Syncs WallpaperDB Project items, collects rich PR metadata and open-issue search indexes with bounded parallelism, and resolves stack registrations and planning context.
- **Shared request budgeting (`githubRequests`)**: Coordinates GitHub CLI calls against primary and secondary quota budgets, persisting budget state through `@wallpaperdb/factory-platform` and deferring automatic refreshes when quota thresholds are reached.
- **Rebase hosting and permission probes (`githubRebaseHosting`, `verifyCiRepairComparison`, `githubPermissionObservations`, `gitPermissionObservations`)**: Validates managed rebase hosting and CI repair comparisons and probes GitHub and Git repository permissions.

## Boundaries and constraints

- Depends only on `@wallpaperdb/factory-capabilities`, `@wallpaperdb/factory-platform`, `drizzle-orm`, `effect`, `zod`, and Node built-ins; it has no dependencies on other Factory adapter packages, `@wallpaperdb/factory-frontend`, or `@wallpaperdb/factory`.
- Executes GitHub operations through the `gh` CLI (and local `git` where verifying ancestry or repository permissions) via `@wallpaperdb/factory-platform`.
- See [`@wallpaperdb/factory`](../../apps/factory/README.md) and the [Factory V2 interface specification](../../docs/factory-interface-v2.md) for quota policy, observation freshness, and service-level orchestration.
