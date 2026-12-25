# Browser journeys

This workspace tests complete user journeys in the WallpaperDB web application. Playwright drives Chromium through the local ingress against real services, so it catches breaks between the web UI and the backend.

## Core coverage

- Sign-in as the seeded user, with saved authentication state reused across specs.
- Upload of committed image fixtures, with every file completing.
- Fresh uploads found in the catalogue through colour and format filters.
- Return from an upload notification to its queue, and keyboard access to wallpaper details.
- Uploaded Wallpapers opened from the grid, by link and from a Biography, including after an Asset outage.
- Asset URL revalidation after a picture is replaced, and download filenames for a Source and a converted Rendition, both with browser caching enabled.
- Upload and removal of Profile pictures, checked from a separate anonymous browser.
- Service readiness before any browser test, with health diagnostics when the stack is down.

The upload journey also runs on a non-secure HTTP origin, `wallpaperdb-http.test`, where `crypto.randomUUID()` is unavailable. This guards development access from remote hostnames such as Tailscale.

## Running

GitHub Actions runs the suite on pull requests and on pushes to `main`. `make ci` skips it. To run it locally:
1. Set `E2E_BASE_TEST_EMAIL` and `E2E_BASE_TEST_PASSWORD` in `apps/web-e2e/.env` to a test account in the development Clerk instance.
2. Make sure `CLERK_SECRET_KEY` is a development `sk_test_` key, either in the environment or in `apps/user/.env`.
3. Run `make test-e2e PACKAGE=web-e2e`. It starts and tears down its own application stack. Pass specs or Playwright options in `ARGS`.

## Constraints

- The Profile picture journey creates a throwaway Clerk user for each attempt and deletes only that user. It refuses production keys and fails, rather than skips, when configuration is missing.
- The catalogue journey uploads unique pixels each time, so existing images can't hide a broken processing path. Those wallpapers stay behind because the application has no deletion flow.
- Results are never cached. Services, infrastructure, and credentials change independently of this workspace.
