# Factory frontend

React and Vite user interface for the Factory Project canvas. It renders the V2 board projection, item dependency routing, activity telemetry, execution controls, and planning views against [`@wallpaperdb/factory-http-contract`](../factory-http-contract/README.md), and builds the static bundle served by [`@wallpaperdb/factory`](../../apps/factory/README.md).

## Capabilities

- **Project canvas and operations UI**: Presents grouped issues, pull request stacks, progressive worker-computed dependency links, attention filters, execution settings, ignored CI check rules, start/resume/retry/cancel controls, and advisory plan previews.
- **Typed V2 HTTP client**: Polls conditional board snapshots, tracks request freshness and disconnects, and preserves command idempotency keys across retries.
- **Static production bundle**: Builds the self-contained HTML, hashed JS/CSS assets, and bundled routing worker consumed by `@wallpaperdb/factory` for serving without a development server.
- **DOM, browser, and expansion benchmarks**: Owns React/jsdom component suites, Playwright browser contracts (Chromium and Firefox), `test:browser:install`, and canvas expansion budget benchmarks.

## Boundaries and constraints

- Depends internally only on `@wallpaperdb/factory-http-contract`; it never imports Factory backend capabilities, persistence, or server composition.
- Separate from the WallpaperDB product UI (`apps/web`).
- See the [Factory frontend development guide](../../docs/factory-frontend.md) for local fake-server development, backend selection, and expansion benchmarking.
