import { expect, type Page, test } from "@playwright/test";
import sharp from "sharp";

import { withDisposableOwner } from "../src/disposable-owner.ts";
import {
  expectCards,
  plainPicture,
  uploadWallpaper,
} from "./catalogue-wallpaper.ts";
import { signIn } from "./owner-asset.ts";
import { journeyTests } from "./tags.ts";

test.use({
  actionTimeout: 15000,
  storageState: { cookies: [], origins: [] },
  video: "on",
});

const picture = async (background: string, width: number, height: number) =>
  sharp(await plainPicture(background))
    .resize(width, height, { fit: "fill" })
    .jpeg()
    .toBuffer();

/** How many of the owner's Wallpapers Gateway can rank by color among those delivered as AVIF. */
async function filterable(page: Page, profileId: string) {
  const response = await page.request.post("/gateway/graphql", {
    data: {
      query: `query($filter:WallpaperFilter,$sort:WallpaperSort) {
        searchWallpapers(filter:$filter,sort:$sort,first:20) { edges { node { wallpaperId } } }
      }`,
      variables: {
        filter: { profileId, rendition: { format: "AVIF" } },
        sort: { color: { targets: [{ color: "#cc2222" }] } },
      },
    },
  });
  const body = await response.json();
  expect(body.errors).toBeUndefined();
  return body.data.searchWallpapers.edges.length;
}

test(
  "replaces a preset with a ratio and clears both without changing the other filters",
  journeyTests,
  async ({ page }) => {
    test.setTimeout(480000);
    await withDisposableOwner(process.env, async (owner) => {
      await signIn(page, owner);
      const upload = async (
        name: string,
        background: string,
        width: number,
        height: number,
      ) =>
        (
          await uploadWallpaper(
            page,
            name,
            await picture(background, width, height),
          )
        ).wallpaperId;
      const desktop = await upload("desktop.jpg", "#cc2222", 3840, 2160);
      // It has the shape of a phone and is smaller than every phone preset.
      const phone = await upload("phone.jpg", "#2244cc", 540, 960);
      await expect
        .poll(() => filterable(page, owner.id), { timeout: 90000 })
        .toBe(2);

      const opener = (selection: string) =>
        page.getByRole("button", {
          name: `Size and shape: ${selection}`,
          exact: true,
        });
      const chooser = page.getByRole("dialog", {
        name: "Size and shape",
        exact: true,
      });
      const option = (name: string) =>
        chooser.getByRole("button", { name, exact: true });
      const openFilters = () =>
        page
          .getByRole("button", { name: "Toggle filters", exact: true })
          .click();
      const othersKept = async () => {
        await expect(
          page
            .getByRole("group", { name: "Format", exact: true })
            .getByRole("button", { name: "AVIF", exact: true }),
        ).toHaveAttribute("aria-pressed", "true");
        await expect(
          page.getByRole("button", { name: /^Edit #cc2222$/i }),
        ).toBeVisible();
        await expect(page).toHaveURL(new RegExp(`profileId=${owner.id}`));
      };
      const capture = async (name: string) =>
        test.info().attach(name, {
          body: await page.screenshot(),
          contentType: "image/png",
        });

      await page.goto(
        `/web/?profileId=${owner.id}&format=avif&color=%23cc2222`,
      );
      await expectCards(page, [desktop, phone]);
      await openFilters();

      await opener("Any size and shape").click();
      await expect(option("Any size and shape")).toHaveAttribute(
        "aria-pressed",
        "true",
      );
      await capture("chooser-desktop");
      await option("1920 × 1080").click();
      await expect(chooser).toBeHidden();
      await expectCards(page, [desktop]);
      await othersKept();

      // The phone picture only appears when no minimum of the preset is left.
      await opener("1920 × 1080 or larger").click();
      await option("9:16").click();
      await expectCards(page, [phone]);
      await othersKept();
      await opener("9:16, any size").click();
      await option("1080 × 1920").click();
      await expect(
        page.getByText("No wallpapers match these filters."),
      ).toBeVisible();
      await othersKept();

      await page.setViewportSize({ width: 390, height: 844 });
      await opener("1080 × 1920 or larger").click();
      await expect(option("1080 × 1920")).toHaveAttribute(
        "aria-pressed",
        "true",
      );
      await capture("chooser-mobile");
      await option("9:16").click();
      await expectCards(page, [phone]);
      await page.reload();
      await expectCards(page, [phone]);
      await openFilters();
      await othersKept();

      await opener("9:16, any size").click();
      await option("Any size and shape").click();
      await expectCards(page, [desktop, phone]);
      await expect(opener("Any size and shape")).toBeVisible();
      await expect(page).not.toHaveURL(/sizeAndShape=/);
      await othersKept();
    });
  },
);
