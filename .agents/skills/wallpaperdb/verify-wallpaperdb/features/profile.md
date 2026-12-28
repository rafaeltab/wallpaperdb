# Profile settings

A signed-in user edits their Display name, Handle, Biography, and picture, then sees the saved Profile on its public page.

## Sub-features

- `profile-display-name` edits the Display name.
- `profile-biography` edits the Markdown Biography with a preview.
- `profile-picture` uploads, crops, or removes the picture.
- `profile-public` shows the saved Profile at its public page.

## How to get to it (user POV)

- Open `/web/settings/profile`.
- Choose `View profile`, then `Open your profile`, to reach the public page.

## Driving it with verify-drive

Preconditions:

- Signed in (the default). The base user is shared, so restore every field you change before the journey ends.

- **Open settings.** `await page.goto("/web/settings/profile")`.
- **Read the current Biography.** Choose `Edit biography`. Save `await page.getByRole("textbox", { name: "Biography Markdown", exact: true }).inputValue()` for the restore.
- **Edit it.** Fill that textbox with a unique marker, such as `Verified <timestamp>`, and choose `Save biography`. The settings page shows the marker.
- **Public view.** Choose `View profile`. The dialog named `Profile preview` has the link `Open your profile`. `journey.webm` doesn't show the tab it opens. Pass the link's `href` to `page.goto` instead. Reload the public page until it shows the marker, with a deadline.
- **Proof.** Capture the public page.
- **Restore.** Return to settings, set the Biography back to the saved value, and choose `Save biography`.

For `profile-picture`:

- **Open the editor.** On the settings page, choose `Edit profile picture`. The dialog named `Profile picture` opens. If it has a `Reset` button, the User already has a picture that you can't restore, so stop and report it.
- **Choose a picture.** Wait until `page.getByLabel("Choose picture", { exact: true })` is enabled, because the editor ignores a file chosen earlier. Then call its `setInputFiles(<absolute path>)`. The image named `Selected avatar` appears.
- **Save it.** Choose `Apply`. The dialog closes, and the image named `<Display name>'s profile picture` in `main` shows the picture instead of initials.
- **Public view.** Open the public page as above. Reload until the same image shows the picture, with a deadline.
- **Proof.** Capture the public page.
- **Restore.** Return to settings, choose `Edit profile picture`, `Reset`, then `Use generated avatar`. The dialog closes and the image shows initials.

## Gotchas

- Public pages read Gateway's projection, so a saved edit can take a few seconds to appear there.
- If another run changed the Biography at the same time, settings shows a conflict and keeps your draft. Report it; don't overwrite.
- The picture editor runs in a real browser with workers. Use the fixtures in `apps/web-e2e/fixtures/` whose names start with `profile-`.
