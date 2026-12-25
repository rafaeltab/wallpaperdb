import { expect, type Locator, type Page, test } from "@playwright/test";

import { withDisposableOwner } from "../src/disposable-owner.ts";
import { withAssetServiceStopped } from "./asset-service.ts";
import {
  pictureWithUnknownColors,
  plainPicture,
  type PublishedWallpaper,
  uploadWallpaper,
} from "./catalogue-wallpaper.ts";
import { signIn } from "./owner-asset.ts";
import { journeyTests } from "./tags.ts";

test.use({
  actionTimeout: 15000,
  storageState: { cookies: [], origins: [] },
  video: "on",
});

const card = (page: Page, { wallpaperId }: PublishedWallpaper) =>
  page.getByRole("button", { name: `Wallpaper ${wallpaperId}`, exact: true });
const details = (page: Page) =>
  page.getByRole("dialog", { name: "Wallpaper Details", exact: true });
const fact = (panel: Locator, label: string) =>
  panel.locator("dt", { hasText: label }).locator("xpath=../dd");
const pictureIn = (page: Page) =>
  page.getByRole("img", { name: "Wallpaper 1280×720", exact: true });

/** Opens the owner's grid once Asset can make smaller images of this Wallpaper. */
async function openGrid(
  page: Page,
  owner: { id: string },
  wallpaper: PublishedWallpaper,
) {
  await expect(async () => {
    await page.goto(`/web/?profileId=${owner.id}`);
    await expect(card(page, wallpaper).locator("img")).toHaveAttribute(
      "src",
      /[?&]range=sdr/,
      { timeout: 2000 },
    );
  }).toPass({ timeout: 90000 });
}

/** Expects a loaded picture, and returns the URL the browser chose for it. */
async function shown(picture: Locator) {
  await expect(picture).toHaveCSS("opacity", "1");
  const { url, width } = await picture.evaluate((image: HTMLImageElement) => ({
    url: image.currentSrc,
    width: image.naturalWidth,
  }));
  expect(width).toBeGreaterThan(0);
  return new URL(url);
}

test(
  "an uploaded Wallpaper opens from the grid and by its link, and recovers from an outage",
  journeyTests,
  async ({ page, browser }) => {
    test.setTimeout(400000);
    await withDisposableOwner(process.env, async (owner) => {
      await signIn(page, owner);
      const wallpaper = await uploadWallpaper(
        page,
        "mountains.png",
        await plainPicture("#2f6f4f"),
      );
      const link = `/web/wallpapers/${wallpaper.wallpaperId}`;
      const assetPath = `/asset/assets/${wallpaper.assetId}`;

      await openGrid(page, owner, wallpaper);
      await card(page, wallpaper).focus();
      await page.keyboard.press("Enter");
      const detailsLink = page.getByRole("link", {
        name: "View details",
        exact: true,
      });
      await page.keyboard.press("Tab");
      await expect(detailsLink).toBeFocused();
      // Interactive actions must be siblings of the card button, never nested.
      expect(
        await detailsLink.evaluate((element) => element.closest("button")),
      ).toBeNull();
      const opened = page.waitForEvent("popup");
      await page.keyboard.press("Enter");
      const popup = await opened;
      await expect(popup).toHaveURL(new RegExp(`${link}$`));
      const panel = details(popup);
      await expect(panel).toHaveAccessibleDescription(/wallpaper/i);
      await expect(fact(panel, "Size")).toHaveText("1280×720");
      await expect(fact(panel, "Format")).toHaveText("PNG");
      await expect(fact(panel, "Colors")).toHaveText("sRGB");
      await expect(panel.getByRole("link", { name: /@/ })).toBeVisible();
      await popup.keyboard.press("Escape");
      await expect(panel).not.toBeVisible();
      const chosen = await shown(pictureIn(popup));
      expect(chosen.pathname).toBe(assetPath);
      expect(Object.fromEntries(chosen.searchParams)).toMatchObject({
        fit: "inside",
        range: "sdr",
      });
      await popup.close();

      const visitor = await browser.newContext({
        storageState: { cookies: [], origins: [] },
      });
      try {
        const direct = await visitor.newPage();
        const asked: string[] = [];
        direct.on("request", (request) => {
          if (
            request.resourceType() === "image" &&
            new URL(request.url()).pathname === assetPath
          )
            asked.push(request.url());
        });
        await withAssetServiceStopped(async () => {
          await direct.goto(link);
          await expect(details(direct)).toContainText(
            "More details are temporarily unavailable.",
          );
          await direct.keyboard.press("Escape");
          await expect(direct.getByRole("alert")).toContainText(
            "This image is temporarily unavailable.",
          );
          // Once the three automatic retries have failed, only the visitor can ask again.
          await expect
            .poll(() => asked.length, { timeout: 90000 })
            .toBeGreaterThanOrEqual(4);
          await expect(
            direct.getByRole("button", { name: "Try image again" }),
          ).toBeEnabled();
        });
        const loads: string[] = [];
        direct.on("load", () => loads.push(direct.url()));
        await direct.getByRole("button", { name: "Try image again" }).click();
        await shown(pictureIn(direct));
        await expect(direct.getByRole("alert")).not.toBeVisible();
        await direct.keyboard.press("i");
        await details(direct)
          .getByRole("button", { name: "Try details again" })
          .click();
        await expect(fact(details(direct), "Format")).toHaveText("PNG");
        expect(loads).toEqual([]);
      } finally {
        await visitor.close();
      }
    });
  },
);

test(
  "a Wallpaper with unknown facts shows its original without made-up values",
  journeyTests,
  async ({ page }) => {
    test.setTimeout(240000);
    await withDisposableOwner(process.env, async (owner) => {
      await signIn(page, owner);
      const wallpaper = await uploadWallpaper(
        page,
        "unknown-colors.png",
        await pictureWithUnknownColors("#6f4f2f"),
      );
      const panel = details(page);
      await expect(async () => {
        await page.goto(`/web/wallpapers/${wallpaper.wallpaperId}`);
        await expect(fact(panel, "Colors")).toHaveText("Unknown", {
          timeout: 5000,
        });
      }).toPass({ timeout: 90000 });
      await expect(fact(panel, "Size")).toHaveText("1280×720");
      await expect(fact(panel, "Color depth")).toHaveText("8-bit");
      await expect(panel).toContainText("this original can't be converted");
      await page.keyboard.press("Escape");
      const chosen = await shown(pictureIn(page));
      expect(chosen.pathname + chosen.search).toBe(
        `/asset/assets/${wallpaper.assetId}`,
      );
    });
  },
);

test(
  "a Biography embeds an uploaded Wallpaper that visitors can open",
  journeyTests,
  async ({ page, browser }) => {
    test.setTimeout(240000);
    await withDisposableOwner(process.env, async (owner) => {
      const profile = await signIn(page, owner);
      const wallpaper = await uploadWallpaper(
        page,
        "forest.png",
        await plainPicture("#2f4f6f"),
      );
      await openGrid(page, owner, wallpaper);

      await page.goto("/web/settings/profile");
      await page
        .getByRole("button", { name: "Edit biography", exact: true })
        .click();
      const biography = page.getByRole("textbox", {
        name: "Biography Markdown",
        exact: true,
      });
      await biography.fill(
        `My favorite:\n\n![Forest at dawn](wallpaper:${wallpaper.wallpaperId})`,
      );
      await page
        .getByRole("button", { name: "Save biography", exact: true })
        .click();
      await expect(biography).not.toBeVisible();

      const visitor = await browser.newContext({
        storageState: { cookies: [], origins: [] },
      });
      try {
        const publicPage = await visitor.newPage();
        const embedded = publicPage.getByRole("img", {
          name: "Forest at dawn",
          exact: true,
        });
        await expect(async () => {
          await publicPage.goto(
            `/web/profiles/@${String(profile.body?.handle)}`,
          );
          await expect(embedded).toBeVisible({ timeout: 5000 });
        }).toPass({ timeout: 60000 });
        const chosen = await shown(embedded);
        expect(chosen.pathname).toBe(`/asset/assets/${wallpaper.assetId}`);
        expect(chosen.searchParams.get("fit")).toBe("inside");
        await test.info().attach("embedded", {
          body: await publicPage.screenshot(),
          contentType: "image/png",
        });

        await embedded.click();
        await expect(publicPage).toHaveURL(
          new RegExp(`/wallpapers/${wallpaper.wallpaperId}$`),
        );
        await expect(fact(details(publicPage), "Format")).toHaveText("PNG");
        await publicPage.keyboard.press("Escape");
        await shown(pictureIn(publicPage));
      } finally {
        await visitor.close();
      }
    });
  },
);
