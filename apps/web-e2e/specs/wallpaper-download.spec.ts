import { readFile } from "node:fs/promises";

import { expect, type Locator, type Page, test } from "@playwright/test";
import sharp from "sharp";

import { withDisposableOwner } from "../src/disposable-owner.ts";
import { withAssetServiceStopped } from "./asset-service.ts";
import {
  pictureWithUnknownColors,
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

const downloadPanel = (page: Page) =>
  page.getByRole("dialog", { name: "Download", exact: true });
const size = (panel: Locator, name: string | RegExp) =>
  panel.getByRole("radio", { name });

/** Opens the panel once Asset has checked the upload. */
async function openPanel(page: Page, link: string, ready: string | RegExp) {
  const panel = downloadPanel(page);
  await expect(async () => {
    await page.goto(link);
    const details = page.getByRole("dialog", { name: "Wallpaper Details" });
    await page.keyboard.press("Escape");
    await expect(details).not.toBeVisible({ timeout: 1000 });
    await page.getByRole("button", { name: "Download", exact: true }).click();
    await expect(panel.getByText(ready).first()).toBeVisible({ timeout: 5000 });
  }).toPass({ timeout: 90000 });
  return panel;
}

/** Runs an action that downloads, and reads the file the browser saved. */
async function saved(page: Page, action: () => Promise<void>) {
  const started = page.waitForEvent("download", { timeout: 60000 });
  await action();
  const download = await started;
  const bytes = await readFile(await download.path());
  const { width, height, format } = await sharp(bytes).metadata();
  return {
    name: download.suggestedFilename(),
    bytes,
    size: `${width} × ${height}`,
    format,
  };
}

test(
  "a visitor downloads the original, the size of their screen and a preset, also after an outage",
  journeyTests,
  async ({ page, browser }) => {
    test.setTimeout(400000);
    await withDisposableOwner(process.env, async (owner) => {
      await signIn(page, owner);
      const picture = await plainPicture("#2f6f4f", {
        width: 3000,
        height: 2000,
      });
      const wallpaper = await uploadWallpaper(page, "mountains.png", picture);
      const visitor = await browser.newContext({
        storageState: { cookies: [], origins: [] },
        viewport: { width: 1600, height: 900 },
        screen: { width: 1600, height: 900 },
      });
      try {
        const visited = await visitor.newPage();
        const panel = await openPanel(
          visited,
          `/web/wallpapers/${wallpaper.wallpaperId}`,
          "Too large",
        );
        const submit = panel.getByRole("button", {
          name: "Download",
          exact: true,
        });
        const click = () => submit.click();
        await expect(size(panel, /3840 × 2160/)).toBeDisabled();
        await expect(panel).toContainText("this picture is 3000 × 2000");

        const original = await saved(visited, click);
        expect(original.name).toBe(`${wallpaper.assetId}.png`);
        expect(original.bytes.equals(picture)).toBe(true);

        await size(panel, "Current device 1600 × 900").check();
        await expect(panel).toContainText("1350 × 900 · PNG");
        expect(await saved(visited, click)).toMatchObject({
          name: `${wallpaper.assetId}.png`,
          size: "1350 × 900",
          format: "png",
        });

        // The rest of the choices work without a mouse.
        await visited.keyboard.press("Escape");
        await expect(panel).not.toBeVisible();
        await visited.keyboard.press("d");
        await size(panel, /Current device/).focus();
        await visited.keyboard.press("ArrowDown");
        await expect(size(panel, "1920 × 1080")).toBeChecked();
        await expect(panel).toContainText("1620 × 1080 · PNG");
        await expect(panel).toContainText(
          "This shape differs from the original.",
        );
        await visited.keyboard.press("Tab");
        await visited.keyboard.press("Tab");
        await expect(
          panel.getByRole("combobox", { name: "Format" }),
        ).toBeFocused();
        await visited.keyboard.type("JPEG");
        await expect(panel).toContainText("1620 × 1080 · JPEG");
        await visited.keyboard.press("Tab");
        await expect(submit).toBeFocused();
        const enter = () => visited.keyboard.press("Enter");
        const preset = {
          name: `${wallpaper.assetId}.jpg`,
          size: "1620 × 1080",
          format: "jpeg",
        };
        expect(await saved(visited, enter)).toMatchObject(preset);
        await test.info().attach("preset", {
          body: await visited.screenshot(),
          contentType: "image/png",
        });

        await withAssetServiceStopped(async () => {
          await enter();
          await expect(panel.getByRole("alert")).toContainText(
            "temporarily unavailable. Your choices are kept.",
          );
          await expect(size(panel, "1920 × 1080")).toBeChecked();
        });
        expect(await saved(visited, enter)).toMatchObject(preset);
        await expect(panel.getByRole("alert")).not.toBeVisible();
      } finally {
        await visitor.close();
      }
    });
  },
);

test(
  "a phone offers only the original of a Wallpaper with unknown colors, and says why",
  journeyTests,
  async ({ page, browser }) => {
    test.setTimeout(240000);
    await withDisposableOwner(process.env, async (owner) => {
      await signIn(page, owner);
      const picture = await pictureWithUnknownColors("#6f4f2f");
      const wallpaper = await uploadWallpaper(page, "unknown.jpg", picture);
      const phone = await browser.newContext({
        storageState: { cookies: [], origins: [] },
        viewport: { width: 360, height: 640 },
        screen: { width: 360, height: 640 },
        deviceScaleFactor: 3,
        hasTouch: true,
        isMobile: true,
      });
      try {
        const visited = await phone.newPage();
        const panel = await openPanel(
          visited,
          `/web/wallpapers/${wallpaper.wallpaperId}`,
          "Some details are unknown, so this original can't be converted.",
        );
        const { x, y, width, height } = (await panel.boundingBox()) ?? {
          x: -1,
          y: -1,
          width: 0,
          height: 0,
        };
        expect(Math.min(x, y)).toBeGreaterThanOrEqual(0);
        expect(x + width).toBeLessThanOrEqual(360);
        expect(y + height).toBeLessThanOrEqual(640);
        expect(
          await panel.evaluate((element) => element.scrollWidth),
        ).toBeLessThanOrEqual(Math.ceil(width));
        await expect(size(panel, /Current device/)).toBeDisabled();
        await expect(size(panel, /^1080 × 1920/)).toBeDisabled();
        await expect(size(panel, /Original/)).toBeChecked();
        await test.info().attach("phone", {
          body: await visited.screenshot(),
          contentType: "image/png",
        });
        const original = await saved(visited, () =>
          panel.getByRole("button", { name: "Download", exact: true }).tap(),
        );
        expect(original.name).toBe(`${wallpaper.assetId}.jpg`);
        expect(original.bytes.equals(picture)).toBe(true);
      } finally {
        await phone.close();
      }
    });
  },
);
