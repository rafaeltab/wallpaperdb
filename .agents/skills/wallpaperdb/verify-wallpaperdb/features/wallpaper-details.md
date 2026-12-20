# Wallpaper details

A visitor opens a wallpaper, compares its renditions, picks one to display, and downloads or shares it.

## Sub-features

- `details-view` shows the wallpaper with contributor attribution and metadata.
- `details-renditions` lists the renditions and switches the displayed one.
- `details-download` downloads the original or a selected size.
- `details-share` shares the link.

## How to get to it (user POV)

- Choose `View details` on an expanded gallery card. It opens a new tab.
- Open `/web/wallpapers/<wallpaperId>`.

## Driving it with verify-drive

Preconditions:

- A public wallpaper with a known `wlpr_` `wallpaperId`, arranged as in [Browse the gallery](gallery.md).

- **Open details.** `await page.goto("/web/wallpapers/<wallpaperId>")`. `wallpaper-container` shows an image.
- **Renditions.** The dialog named `Wallpaper Details` opens with the page. Choose a button named `Set <width>×<height> as display` in it, then press `Escape`. The dialog closes and the image in `wallpaper-container` has the accessible name `Wallpaper <width>×<height>`. Press `i` to open the dialog again.
- **Download.** Start `page.waitForEvent("download")`, choose `Download original`. The download's `suggestedFilename()` is not empty.
- **Proof.** Capture the page after switching renditions.

## Gotchas

- Renditions appear as the variant generator finishes them. The list can grow for a short while after publication.
- `fixture-a.png` is 1280×720. Its renditions include 853×480.
- From the gallery, `View details` opens a popup. Get it with `page.waitForEvent("popup")`, not by waiting on `page`.
