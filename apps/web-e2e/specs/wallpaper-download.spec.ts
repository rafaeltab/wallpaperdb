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
  const { width, height, format, hasAlpha } = await sharp(bytes).metadata();
  return {
    name: download.suggestedFilename(),
    bytes,
    width,
    height,
    size: `${width} × ${height}`,
    format,
    hasAlpha,
  };
}

/** A 3000 × 2000 transparent PNG with a red left edge, green center, and clear top-left strip. */
async function patternedTransparentPicture() {
  const width = 3000;
  const height = 2000;
  const redEdge = await sharp({
    create: { width: 300, height: 1400, channels: 4, background: "#cc2222" },
  })
    .png()
    .toBuffer();
  const center = await sharp({
    create: { width: 2400, height: 1600, channels: 4, background: "#2f9f4f" },
  })
    .png()
    .toBuffer();
  return sharp({
    create: {
      width,
      height,
      channels: 4,
      background: { r: 0, g: 0, b: 0, alpha: 0 },
    },
  })
    .composite([
      { input: center, left: 300, top: 200 },
      { input: redEdge, left: 0, top: 300 },
    ])
    .png()
    .toBuffer();
}

async function pixelRgb(bytes: Buffer, x: number, y: number) {
  const { data } = await sharp(bytes)
    .extract({ left: x, top: y, width: 1, height: 1 })
    .removeAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  return [data[0], data[1], data[2]];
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
        await expect(
          panel.getByRole("button", { name: "Show more" }),
        ).toBeFocused();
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

test(
  "a visitor customizes size, fits, single-axis derivation, transparency, and toggles the dialog",
  journeyTests,
  async ({ page, browser }) => {
    test.setTimeout(400000);
    await withDisposableOwner(process.env, async (owner) => {
      await signIn(page, owner);
      const picture = await patternedTransparentPicture();
      const wallpaper = await uploadWallpaper(page, "transparent.png", picture);
      const visitor = await browser.newContext({
        storageState: { cookies: [], origins: [] },
        viewport: { width: 1440, height: 900 },
        screen: { width: 1440, height: 900 },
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

        await panel.getByRole("button", { name: "Show more" }).click();
        await expect(panel).toHaveAttribute("data-expanded", "true");
        await expect(size(panel, "1920 × 1200")).toBeVisible();

        const widthInput = panel.getByRole("textbox", { name: "Width" });
        const heightInput = panel.getByRole("textbox", { name: "Height" });
        const fitSelect = panel.getByRole("combobox", { name: "Fit" });

        // Single-axis width derivation: 1200 × ? on 3000 × 2000 -> 1200 × 800
        await widthInput.fill("1200");
        await expect(panel).toContainText("1200 × 800 · PNG");
        await expect(fitSelect).toBeDisabled();
        expect(await saved(visited, click)).toMatchObject({
          size: "1200 × 800",
          format: "png",
        });

        // Single-axis height derivation: ? × 1000 on 3000 × 2000 -> 1500 × 1000
        await widthInput.fill("");
        await heightInput.fill("1000");
        await expect(panel).toContainText("1500 × 1000 · PNG");
        expect(await saved(visited, click)).toMatchObject({
          size: "1500 × 1000",
          format: "png",
        });

        // All four fits on a 1200 × 1200 square target
        await widthInput.fill("1200");
        await heightInput.fill("1200");

        // inside keeps 3:2 proportions -> 1200 × 800
        await expect(panel).toContainText("1200 × 800 · PNG");
        expect(await saved(visited, click)).toMatchObject({
          size: "1200 × 800",
          format: "png",
        });

        // contain pads to 1200 × 1200 with chosen padding color
        await fitSelect.selectOption("contain");
        await expect(panel).toContainText("1200 × 1200 · PNG");
        await expect(panel).toContainText("padded to 1200 × 1200");
        await panel
          .getByRole("textbox", { name: "Padding color" })
          .fill("#112233");
        const contained = await saved(visited, click);
        expect(contained).toMatchObject({ size: "1200 × 1200", format: "png" });
        expect(await pixelRgb(contained.bytes, 600, 10)).toEqual([17, 34, 51]);

        // cover crops left/right edges to 1200 × 1200
        await fitSelect.selectOption("cover");
        await expect(panel).toContainText("cropped to 1200 × 1200");
        const covered = await saved(visited, click);
        expect(covered).toMatchObject({ size: "1200 × 1200", format: "png" });
        // Left edge at y=600 is inside the green center after cropping the 500px sides.
        expect(await pixelRgb(covered.bytes, 10, 600)).toEqual([47, 159, 79]);

        // fill stretches to 1200 × 1200, keeping the red left edge
        await fitSelect.selectOption("fill");
        await expect(panel).toContainText("stretched to 1200 × 1200");
        const filled = await saved(visited, click);
        expect(filled).toMatchObject({ size: "1200 × 1200", format: "png" });
        expect(await pixelRgb(filled.bytes, 10, 600)).toEqual([204, 34, 34]);

        // Transparent original -> opaque PNG via background color
        await panel
          .getByRole("combobox", { name: "Transparency" })
          .selectOption("background");
        await panel
          .getByRole("textbox", { name: "Background color" })
          .fill("#224466");
        await expect(panel).toContainText("Transparency removed");
        const opaque = await saved(visited, click);
        expect(opaque).toMatchObject({
          size: "1200 × 1200",
          format: "png",
          hasAlpha: false,
        });
        expect(await pixelRgb(opaque.bytes, 10, 10)).toEqual([34, 68, 102]);

        // Values above Asset limits are explained and never silently clamped
        await widthInput.fill("9000");
        await expect(widthInput).toHaveValue("9000");
        await expect(submit).toBeDisabled();
        await expect(panel).toContainText("Exceeds the limit of");

        // Toggle Show less / Show more keeps selection and keyboard focus
        await widthInput.fill("1200");
        await heightInput.fill("900");
        const showLess = panel.getByRole("button", { name: "Show less" });
        await showLess.focus();
        await visited.keyboard.press("Enter");
        await expect(panel).toHaveAttribute("data-expanded", "false");
        await expect(
          panel.getByRole("button", { name: "Show more" }),
        ).toBeFocused();
        await expect(panel).toContainText("1200 × 900 · PNG");

        await visited.keyboard.press("Enter");
        await expect(panel).toHaveAttribute("data-expanded", "true");
        await expect(
          panel.getByRole("button", { name: "Show less" }),
        ).toBeFocused();
        await expect(widthInput).toHaveValue("1200");
        await expect(heightInput).toHaveValue("900");
        await expect(fitSelect).toHaveValue("fill");
      } finally {
        await visitor.close();
      }
    });
  },
);
