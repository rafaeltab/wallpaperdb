# Browse the gallery

Anyone can browse the masonry gallery, filter it by contributor, format, aspect ratio, and color, and expand a card to act on a wallpaper.

## Sub-features

- `gallery-cards` shows published wallpapers as cards.
- `gallery-expand` expands a card with `View details`, `Download original`, and `Share`.
- `gallery-filter-format` filters by format, such as `PNG`.
- `gallery-filter-color` ranks by a color or feature preference.
- `gallery-filter-profile` filters by contributor.

## How to get to it (user POV)

- Open `/web/`, or choose the `WallpaperDB` link in the header banner.
- Choose `Toggle filters` to open the filters.

## Driving it with verify-drive

Preconditions:

- A public wallpaper with a known `wallpaperId`. Create it as in [Upload wallpapers](upload.md).
- For the format filter, a wallpaper with variants, whose ID starts with `wlpr_`. The upload page doesn't create one. Arrange it like `arrangeLegacyCatalogueWallpaper` in [the E2E journey helpers](../../../../../apps/web-e2e/specs/journey-helpers.ts): post a PNG to `/ingestor/upload` with the signed-in session's token from `page.evaluate`, then reload the gallery until the card appears. Report this setup in the evidence; it is not a user path.

- **Find the card.** `await page.goto("/web/")`. The button named `Wallpaper <wallpaperId>` is visible with an image inside.
- **Expand it.** Focus the card and press `Enter`. It has `aria-expanded="true"`, and the links and buttons `View details`, `Download original`, and `Share` are visible.
- **Format filter.** Choose `Toggle filters`, then `PNG`. The URL changes and the card is still visible for a PNG upload.
- **Color filter.** Choose `Add color or feature`, fill the `Hex color` textbox with `#336699`, choose `Save`. A `Remove #336699` button appears and the URL contains `colors=`.
- **Proof.** Capture the filtered gallery with the card visible.

## Gotchas

- A new wallpaper reaches the gallery only after Gateway's projection catches up. Reload until the card appears, with a deadline, instead of waiting a fixed time.
- The gallery scrolls infinitely. With many wallpapers, a card can sit on a later page.
- `View details`, `Download original`, and `Share` are siblings of the card button, not inside it. Find them on the page, not inside the card.
