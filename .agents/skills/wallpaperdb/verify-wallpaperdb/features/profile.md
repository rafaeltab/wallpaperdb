# Profile settings

A signed-in user edits their Display name, Handle, Biography, and picture, then sees the saved Profile on its public page.

## Sub-features

- `profile-display-name` edits the Display name.
- `profile-biography` edits the Markdown Biography with a preview.
- `profile-picture` uploads, crops, or removes the picture.
- `profile-public` shows the saved Profile at its public page.

## How to get to it (user POV)

- Open `/web/settings/profile`.
- Choose `View profile` or `Open your profile` to reach the public page.

## Driving it with verify-drive

Preconditions:

- Signed in (the default). The base user is shared, so restore every field you change before the journey ends.

- **Open settings.** `await page.goto("/web/settings/profile")`.
- **Read the current Biography.** Choose `Edit biography`. Save `await page.getByRole("textbox", { name: "Biography Markdown", exact: true }).inputValue()` for the restore.
- **Edit it.** Fill that textbox with a unique marker, such as `Verified <timestamp>`, and choose `Save`. The settings page shows the marker.
- **Public view.** Choose `View profile`. The public page shows the marker. Reload until it appears, with a deadline.
- **Proof.** Capture the public page.
- **Restore.** Return to settings, set the Biography back to the saved value, and choose `Save`.

## Gotchas

- Public pages read Gateway's projection, so a saved edit can take a few seconds to appear there.
- If another run changed the Biography at the same time, settings shows a conflict and keeps your draft. Report it; don't overwrite.
- The picture editor runs in a real browser with workers. Use the fixtures in `apps/web-e2e/fixtures/` whose names start with `profile-`.
