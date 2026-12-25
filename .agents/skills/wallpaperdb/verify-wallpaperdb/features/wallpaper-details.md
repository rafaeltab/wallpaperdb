# Wallpaper details

A visitor opens a wallpaper, reads what is known about it, and downloads or shares it.

## Sub-features

- `details-view` shows the wallpaper with contributor attribution and metadata.
- `details-original` shows the known facts about the original.
- `details-download` downloads the original.
- `details-share` shares the link.

## How to get to it (user POV)

- Choose `View details` on an expanded gallery card. It opens a new tab.
- Open `/web/wallpapers/<wallpaperId>`.

## Driving it with verify-drive

Preconditions:

- A public wallpaper with a known `wallpaperId`. Create it as in [Upload wallpapers](upload.md).

- **Open details.** `await page.goto("/web/wallpapers/<wallpaperId>")`. `wallpaper-container` shows an image.
- **Original.** The dialog named `Wallpaper Details` opens with the page and lists facts such as `Format`. Press `Escape` to close it, and `i` to open it again.
- **Download.** Start `page.waitForEvent("download")`, choose `Download original`. The download's `suggestedFilename()` is not empty.
- **Proof.** Capture the page with the dialog open, and again with it closed.

## Gotchas

- Right after an upload, Asset is still checking the original. The dialog says so, and adds the facts when they are known.
- From the gallery, `View details` opens a popup. Get it with `page.waitForEvent("popup")`, not by waiting on `page`.
