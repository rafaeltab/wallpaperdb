# Upload wallpapers

A signed-in user picks image files, watches the queue upload them, and sees every file complete.

## Sub-features

- `upload-single` uploads one file to completion.
- `upload-multiple` uploads several files with per-file results.
- `upload-retry` retries failed files.

## How to get to it (user POV)

- Open `/web/upload`.
- Drop files on the drop zone, or pick them with the file input.

## Driving it with verify-drive

Preconditions:

- Signed in (the default).
- Use files from `apps/web-e2e/fixtures/`, such as `fixture-a.png`. The journey runs from the repository root, so build the path from `process.cwd()`.

- **Open the page.** `await page.goto("/web/upload")`. `upload-page` is visible.
- **Pick a file.** `await page.getByTestId("file-input").setInputFiles(<absolute path>)`. One `upload-file-item` appears.
- **Completion.** `upload-progress-status` reads `Upload complete` and `upload-progress-percent` reads `100%`. `upload-failed-count` and `retry-failed-button` are absent. Wait up to 60 seconds.
- **Receipt.** Before picking the file, start `page.waitForResponse` for a `POST` ending in `/wallpaper/wallpapers` with status `202`. Its JSON body has the creation's `wallpaperId`, which starts with `wlp_`.
- **Second view.** Also before picking the file, wait for the page's own `GET /wallpaper/wallpapers/<wallpaperId>` poll to return `state: "published"`. That proves processing finished, not only the transfer.

## Gotchas

- Wallpapers uploaded here don't reach the gallery or the details page yet. Public pages need a `wlpr_` ID, and the `wlp_` creation ID fails there with `Error loading wallpaper`.
