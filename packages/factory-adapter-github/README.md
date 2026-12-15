# Factory GitHub adapter

GitHub CLI, GraphQL/REST observation, publication, project sync, and repository permission driven adapters for [`@wallpaperdb/factory`](../../apps/factory/README.md). Extracting this adapter isolates GitHub API translation and request budgeting from pure domain capabilities, SQLite stores, and T3 orchestration so changes cache independently.

## Capabilities

- **Issue, PR, and publication verification**: Reads issue and pull request state, verifies comparison-bound checks and reviews, evaluates landed prerequisites, inspects WallpaperDB Project status, and confirms synced admission evidence.
- **Metadata collection and planning discovery**: Syncs WallpaperDB Project items, collects rich PR metadata and open-issue search indexes with bounded parallelism, and resolves stack registrations and planning context.
- **Shared request budgeting**: Coordinates GitHub CLI calls and [`@wallpaperdb/github-sdk`](../github-sdk/README.md) requests through one request owner against primary and secondary quota budgets, persisting budget state through [`@wallpaperdb/factory-platform`](../factory-platform/README.md) and deferring automatic refreshes when quota thresholds are reached.
- **Rebase hosting and permission probes**: Validates managed rebase hosting and CI repair comparisons and probes GitHub and Git repository permissions. The GitHub probes read through the GitHub SDK.

## Boundaries and constraints

- Depends internally only on [`@wallpaperdb/factory-capabilities`](../factory-capabilities/README.md), [`@wallpaperdb/factory-platform`](../factory-platform/README.md) and [`@wallpaperdb/github-sdk`](../github-sdk/README.md), with no dependencies on other Factory adapters, frontend assets, or the service entry point.
- Executes GitHub operations through the `gh` CLI (and local `git` where verifying ancestry or repository permissions) via [`@wallpaperdb/factory-platform`](../factory-platform/README.md). Operations move to the GitHub SDK one group at a time: quota discovery, permission probes and the reads of a general sync, except stack landings, use it. The [request owner](src/requests.ts) paces both transports from the same budget. The service supplies the SDK client, so this adapter never reads a credential itself.
- See [`@wallpaperdb/factory`](../../apps/factory/README.md) and the [Factory V2 interface specification](../../docs/factory-interface-v2.md) for quota policy, observation freshness, and service-level orchestration.
