# WallpaperDB verification map

These are the maintained recipes for proving the web app's user-facing behavior. Read this index, then use the matching feature file.

## Baseline

- The stack was started with `make verify-start`, and `make verify-doctor` prints `HEALTHY`.
- The catalogue starts empty. Recipes that need a wallpaper upload one first.
- Journeys run signed in as the base user unless a recipe says `--anonymous`.

## Driving conventions

- Write each journey as a file outside the repository and run it with `make verify-drive ARGS='<file> [--anonymous]'`.
- Treat names in quotes as exact accessible names.
- Wrap each user action in `step` and call `capture` after each state worth seeing.

## Feature file shape

Each feature file has an H1 title and one paragraph on what the user sees, then four H2 sections in this order:

1. `Sub-features`: short IDs, one line each.
2. `How to get to it (user POV)`: every entry point.
3. `Driving it with verify-drive`: `Preconditions:`, then labeled steps that pair a user action with the code and the visible result.
4. `Gotchas`: traps that waste or invalidate a run.

## Features

- [Sign in](sign-in.md): the sign-in form and the signed-in user menu.
- [Upload wallpapers](upload.md): the upload queue and its completion state.
- [Browse the gallery](gallery.md): the gallery, its filters, and the expanded card.
- [Wallpaper details](wallpaper-details.md): renditions, download, and share.
- [Profile settings](profile.md): editing the Profile and seeing it on the public page.
