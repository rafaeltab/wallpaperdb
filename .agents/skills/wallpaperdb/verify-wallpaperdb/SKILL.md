---
name: verify-wallpaperdb
description: Prove a WallpaperDB change works by driving the web app in a real browser against a disposable stack, and keep a video, screenshots, and a log as evidence. Use to show your work on user-visible behavior of the web app or the services behind it, before a review or PR. Not for the Factory apps.
---

# Verify WallpaperDB

The web app is the surface people touch. Every service sits behind the Caddy ingress at `http://localhost:$INGRESS_PORT`, with the web app at `/web/`. The verification stack uses this worktree's ports under its own Compose project, `<worktree project>-verify`. It never touches the development stack's containers or volumes.

## Launch

1. Run `make verify-start`. It refuses to start if a port is taken, which usually means this worktree's development stack is running. Stop that stack only if you started it.
2. Wait for `READY http://localhost:<port>/web/`. The first build takes several minutes, so run it in the background. Ready means the web app answers and every service's `/ready` probe passes.

The stack builds images from the current checkout, including uncommitted edits. Restart it after changing code or configuration that the apps use: `make verify-stop verify-start`.

A new stack has no wallpapers. Each recipe in the feature map says how to arrange the ones it needs.

## Doctor

Run `make verify-doctor` first whenever something looks off. It is read-only. It prints `HEALTHY` only when the stack was started by this skill, its ingress port belongs to the verification project, every service is ready, and the apps' code and configuration haven't changed since the build. Otherwise it lists each problem.

## Drive

1. Write a journey file outside the repository, for example `/tmp/wallpaperdb-journeys/upload.ts`:

   ```ts
   export default async ({ page, expect, step, capture }) => {
     await step("open upload", async () => {
       await page.goto("/web/upload");
       await expect(page.getByTestId("upload-page")).toBeVisible();
     });
     await capture("upload-open");
   };
   ```

2. Run `make verify-drive ARGS='/tmp/wallpaperdb-journeys/upload.ts'`. Add `--anonymous` to drive the app signed out.

The journey receives a Playwright `page` and `context`, Playwright's `expect`, the `ingress` origin, `step(label, action)`, which logs each step, and `capture(name)`, which saves a screenshot and an ARIA snapshot. Paths such as `/web/upload` resolve against the ingress.

Without `--anonymous`, the helper first signs in the base user in a separate, unrecorded browser context, so the video never shows the credentials. The credentials come from `apps/web-e2e/.env`, the same account the browser E2E suite uses.

Use the recipes in [the feature map](features/README.md). Prefer ARIA roles with accessible names, then `data-testid` handles. Never use coordinates.

## Evidence

Each drive writes a folder under `$TMPDIR/wallpaperdb-verify/<project>/evidence/`, and prints its path:

- `journey.webm`: the recording of the journey's `page`. Recordings of other tabs are deleted.
- `<name>.png` and `<name>.aria.yml` for each `capture`, plus `final` or `failure`.
- `steps.log`: each step, console errors, page errors, failed requests, and responses with status 400 or higher.
- `result.json`: the status, the journey, and the commit the stack was built from.

To debug a journey, add `--trace` and open the printed file with `pnpm --filter @wallpaperdb/web-e2e exec playwright show-trace <path>`. Never attach or share a trace. It records session cookies, responses, and everything the journey types, such as a password.

A proof meets these standards:

- It goes through the user's path in the UI, not through internal endpoints or test-only setters.
- It shows the action and the resulting state, not only the final screen.
- It checks side effects through a second view. For example, after an upload, find the wallpaper in the gallery or on its details page.
- A skipped entry point is reported as skipped, never as verified through another path.

To show the video in a PR, use $pr-video-attachment.

## Cleanup

Run `make verify-stop`. It removes the stack's containers, volumes, and images, and only for the project this skill started. Evidence stays. Run it after every failed attempt too, so broken stacks don't hold the ports.

## In a boat sandbox

The stack is heavy. To run it on a $boat sandbox instead of this machine:

1. Copy the journey into the sandbox: `boat ssh <id> 'mkdir -p /tmp/wallpaperdb-journeys && cat > /tmp/wallpaperdb-journeys/<name>.ts' < <journey>`. The sandbox ID is in `.boat/default`.
2. Run each step through `make boat-run`, for example `make boat-run ARGS='make verify-start'`.
3. Copy the evidence back: `rsync -a -e "boat ssh" <id>:/tmp/wallpaperdb-verify/ <local dir>/`.

## Gotchas

- Uploads finish asynchronously. Public pages read Gateway's projection, which can take a few seconds to catch up. Wait for the element, never for a fixed time.
- The base user is a shared development Clerk account. Don't change its Profile in ways other runs depend on, and restore anything you change.
- If a file the stack mounts, such as `infra/nats/.generated.conf`, is missing at start, Docker creates a root-owned directory in its place. Later starts then fail with `EISDIR` or `is a directory`. Remove that directory, for example with `docker run --rm -v "$PWD/infra:/n" alpine rm -r /n/<name>`, and start again.
- Uploaded wallpapers stay until `make verify-stop`. Never use `Delete account` as the base user: it deletes the shared Clerk account.
