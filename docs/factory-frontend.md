# Develop the factory frontend

The [factory frontend](../packages/factory-frontend/) opens the Project canvas. It consumes the [V2 HTTP contract](factory-interface-v2.md) through [the typed client](../packages/factory-frontend/src/canvas/client.ts). Tools and setup are defined in [mise.toml](../mise.toml) and the [Makefile](../Makefile).

## Run with fake data

Start the isolated [v2 fake server](../apps/factory/src/http/v2/demo.ts) in one terminal:

```sh
make run PACKAGE=factory SCRIPT=dev:interface-v2
```

Start Vite in another terminal:

```sh
FACTORY_BACKEND_URL=http://127.0.0.1:9402 make run PACKAGE=factory-frontend SCRIPT=dev
```

Open the local URL Vite prints. The board identifies fake data. Configure, start, resume, cancel and preview commands change only the fake server's process-local state. Restarting that server resets the sample.

The [canvas app](../packages/factory-frontend/src/canvas/app.tsx) owns navigation and presentation. Layout, collapse and relationship selection stay client-side. The [polling integration](../packages/factory-frontend/src/canvas/use-factory.ts) fetches conditional snapshots at the server's suggested interval, bounded to 1–30 seconds. Snapshots replace the board atomically; this client does not require SSE or delta support. Failed refreshes retain the prior board and block new commands until observations recover. A lost command response retains its UUID for receipt observation or an explicit retry of the same request.

The [layout](../packages/factory-frontend/src/canvas/geometry.ts) sorts the approximate work order by priority, size and issue number. For each rank it places unavailable ordering before known ranks, with known unmarked fields last. Both unavailable project data and a named option with an unknown rank retain that distinction. Ties use issue-number order. This order is packed upward from the bottom of each issue section.

The [Start panel](../packages/factory-frontend/src/canvas/panels.tsx) keeps the execution-context draft while revalidating current actions. Changed authorization requires reselection; a page reset keeps a selection confirmed by the current board.

## Select a backend

The Project canvas Settings panel edits the factory-wide provider (Codex, Claude or Antigravity), model, reasoning effort, Standard/Fast mode, Claude ultracode and permission level alongside scheduling controls. Suggestions come from the providers enabled in the live T3 installation; switching provider selects its first model and resets the provider-specific choices. Type a supported model ID when it is missing from the default suggestions; saving verifies that exact model and loads its effort and mode choices. Inherited/default selections remain explicit; unsupported saved values remain visible and need correction before saving them. If choices are unavailable, execution selectors are disabled while scheduling controls remain usable. The editor retains its captured values and version during refreshes and blocks stale saves. See the [controls](../packages/factory-frontend/src/canvas/execution-controls.tsx) and [configuration command](../packages/factory-http-contract/src/protocol.ts).

Use **Ignored CI checks** in Settings to select observed check names and apply repository-wide rules. Names are case-sensitive. Saved names remain removable after they stop appearing. The Project canvas excludes those checks from the current-head CI summary and PR details retain the original results. Factory also excludes them from hosted CI readiness and repair decisions. See the [Settings controls](../packages/factory-frontend/src/canvas/ignored-ci-checks.tsx) and the Factory mode policy in $babysit-pr.

Job and plan details show captured execution settings separately from observed T3 selections. Unknown values are not inferred from current factory settings. Changes apply to new executions; existing jobs and their retries retain their settings as described in [factory operations](../apps/factory/OPERATIONS.md#execution-settings).

Set `FACTORY_BACKEND_URL` to the backend's private HTTP origin. No machine identity or credentials belong in frontend source. The [Vite configuration](../packages/factory-frontend/vite.config.ts) proxies `/api` to that origin. It translates requests from its own development page to the backend origin; other Origins remain unchanged. Production uses the backend's origin checks without a development proxy.

Never start a development factory against copied production jobs, since observation can advance existing work. Backend setup and activation are documented in [factory operations](../apps/factory/OPERATIONS.md).

## Verify changes

The [factory frontend package](../packages/factory-frontend/package.json) owns the frontend build and checks:

```sh
make check PACKAGE=factory-frontend
make test-unit PACKAGE=factory-frontend
make test-integration PACKAGE=factory-frontend
```

The [browser integration journey](../packages/factory-frontend/test/canvas.test.ts) exercises the actual Vite proxy and fake HTTP server. Set `FACTORY_DEMO_DIRECTORY` to an outside-repository directory when running it to retain a recording and screenshot.

The [factory frontend build](../packages/factory-frontend/package.json) produces `packages/factory-frontend/dist/frontend`, and the [factory build script](../apps/factory/package.json) copies it into `apps/factory/dist/frontend`. [Installation](../apps/factory/scripts/install.ts) includes it in the pinned release alongside the backend. The backend serves `/` and hashed `/assets` paths from that release, without GitHub/T3 calls or a Vite server. Production activation remains an explicit host operation using the existing installation contract.

## Factory activity

The [activity display](../packages/factory-frontend/src/canvas/activity.tsx) replaces the admissions indicator. Hover or keyboard focus opens its details; click pins them, and Escape or an outside click dismisses them. Admission controls and needs attention remain separate. [Frontend calculations](../packages/factory-frontend/src/canvas/activity-model.ts) own category order, summary priority, distinct current-item counts and newest-current-item durations. Unknown lifecycle coverage cannot establish Idle. Paused admissions change the summary dot without changing the activity label.

The [request lifetime](../packages/factory-frontend/src/canvas/use-factory.ts) polls local board facts independently of external discovery, bounds attempts, retains the display for two failures and reports Disconnected after three. Successful responses reset the failure count and date the last successful refresh. The display advances elapsed time locally and releases its timers and listeners on unmount. The [browser integration journey](../packages/factory-frontend/test/activity-browser.test.ts) covers live switching, focus, hover, narrow layouts and reduced motion. Set `FACTORY_ACTIVITY_EVIDENCE` to retain its recording and screenshots outside the repository.

## Project item and dependency link publication

The [Project canvas](../packages/factory-frontend/src/canvas/canvas.tsx) publishes the current Project item placement immediately. Initial rendering, collapse and expansion do not wait for Item dependency links. Navigation, selection and current item actions remain available while the viewport reports routing activity through `aria-busy`.

The [routing worker](../packages/factory-frontend/src/canvas/item-dependency-link-worker.ts) publishes its first finished link immediately, then sends additional completed links in batches about every 16 ms. Links are routed in order because terminal reservations and earlier paths affect later paths. Progressive publication preserves that ordering and the final result. A slow individual link can delay the next batch.

The [routing session](../packages/factory-frontend/src/canvas/routing.ts) retains the preceding completed scene's routes. Before reusing a route, it validates every attempted search window against its endpoints, ordered obstacles, terminal reservations and occupied lanes. Unrelated geometry can therefore reuse a route without repeating its path search; a changed dependency invalidates it conservatively.

The [React integration](../packages/factory-frontend/src/canvas/use-item-dependency-links.ts) retains an old visible path during replacement only when its endpoints and terminal fan remain unchanged and newly placed obstacles do not cross it. This temporary visibility check does not certify the final route. The worker still validates or recomputes it. Equal results retain their object and SVG identity, so adding other links does not rewrite an unchanged path. Obsolete progress and completions cannot publish into a newer scene. If routing fails, the current Project items remain available and the canvas reports the error.

The [held-worker browser check](../packages/factory-frontend/test/project-canvas-generation.test.ts) covers immediate item placement, partial links, obsolete results, deletion and SVG retention. The [executor suite](../packages/factory-frontend/test/item-dependency-link-executor.test.ts) checks bounded work, progress, failure and disposal.

## Measure canvas expansion

Run the [expansion budget check](../packages/factory-frontend/scripts/benchmark-project-canvas-expansion.ts) separately from coverage-instrumented correctness checks:

```sh
make run PACKAGE=factory-frontend SCRIPT=bench:project-canvas-expansion ARGS='--rounds 5'
```

The check builds the production frontend and runs Chromium and Firefox against controlled HTTP responses. It uses three fixed synthetic 100-item scenes, including a 75-link scene, without connecting to a running backend. It measures both the first expansion of previously uncomputed routes and repeat expansion from all collapsed. Timing starts at the Expand all click. It records the following independent milestones, each including the next animation-frame boundary:

- `itemsReadyMs`: all expected Project item and group geometry is present and visible, even if links are pending.
- `firstLinkMs`: at least one complete expected dependency link is visible alongside the current geometry. A valid retained link counts; a stale or mismatched path does not.
- `durationMs`: the complete expected geometry and dependency links are published and routing is idle.

The output also retains observed link publication counts over time. The default 100 ms budget still applies to full completion, not the earlier item milestone. Every measured current completion sample must be below that budget; a failure exits nonzero. Individual samples and observed ranges remain available rather than hiding slow runs.

The [saved expectations](../packages/factory-frontend/test/fixtures/canvas/expansion100.json) preserve original placement and link geometry. Keep these expectations fixed when optimizing. The existing [routing suite](../packages/factory-frontend/test/item-dependency-links.test.ts) checks additional title modes, collapsed scenes, and routing failures.

Use `--report-only` to capture a failing performance baseline while still enforcing output correctness. Use `--compare-source /path/to/frozen/frontend` to alternate the current and reference production builds within each round; the timing budget applies to the current build and correctness applies to both. These measurements describe the selected host, browsers, workload, and build mode, rather than a hardware-independent latency guarantee.

Set `FACTORY_DEMO_DIRECTORY` to retain a video of each expansion scenario for a demonstration. Recorded runs label their timings as demonstration data; use an unrecorded run for performance acceptance.
