import { readFile } from "node:fs/promises";

import { expect, type Page, test } from "@playwright/test";
import sharp from "sharp";

import { withDisposableOwner } from "../src/disposable-owner.ts";
import { attachProfilePicture } from "./owner-asset.ts";
import { journeyTests } from "./tags.ts";

test.use({ actionTimeout: 15000, storageState: { cookies: [], origins: [] } });

/** Saves the Asset URL through a client-managed link download and reads what the browser suggested. */
async function download(page: Page, url: string) {
  await page.goto("/web/");
  const started = page.waitForEvent("download");
  await page.evaluate((href) => {
    const link = document.createElement("a");
    link.href = href;
    // The response's filename must win over a client's own suggestion.
    link.download = "client-suggestion";
    document.body.append(link);
    link.click();
    link.remove();
  }, url);
  const saved = await started;
  const bytes = await readFile(await saved.path());
  return {
    filename: saved.suggestedFilename(),
    bytes,
    format: (await sharp(bytes).metadata()).format,
  };
}

test(
  "Downloads from an Asset URL suggest the Asset ID with the actual extension",
  journeyTests,
  async ({ page }) => {
    test.setTimeout(120000);
    await withDisposableOwner(process.env, async (owner) => {
      const picture = await sharp({
        create: { width: 512, height: 512, channels: 3, background: "#00ff00" },
      })
        .webp({ lossless: true })
        .toBuffer();
      const assetId = await attachProfilePicture(page, owner, picture);
      const url = `/asset/assets/${assetId}`;

      const source = await download(page, url);
      expect(source.filename).toBe(`${assetId}.webp`);
      expect(source.bytes.equals(picture)).toBe(true);

      // Profile pictures accept only WebP Sources, so the Rendition converts to PNG.
      const rendition = `${url}?w=256&format=png`;
      await expect
        .poll(async () => (await page.request.get(rendition)).status(), {
          timeout: 30000,
        })
        .toBe(200);
      const converted = await download(page, rendition);
      expect(converted.filename).toBe(`${assetId}.png`);
      expect(converted.format).toBe("png");
    });
  },
);
