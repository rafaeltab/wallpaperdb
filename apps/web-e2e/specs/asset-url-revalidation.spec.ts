import { expect, type Page, type Response, test } from "@playwright/test";
import sharp from "sharp";

import { withDisposableOwner } from "../src/disposable-owner.ts";
import { attachProfilePicture, call, propose } from "./owner-asset.ts";
import { journeyTests } from "./tags.ts";

test.use({ actionTimeout: 15000, storageState: { cookies: [], origins: [] } });

/** Loads the Asset URL as an image in a new document and samples its centre pixel. */
async function displayed(page: Page, url: string) {
  await page.goto("/web/");
  const response = page.waitForResponse(
    (candidate) => new URL(candidate.url()).pathname === url,
  );
  const pixel = await page.evaluate(async (src) => {
    const image = new Image();
    image.src = src;
    await image.decode();
    const canvas = document.createElement("canvas");
    canvas.width = image.naturalWidth;
    canvas.height = image.naturalHeight;
    const context = canvas.getContext("2d");
    if (!context) throw new Error("Missing canvas");
    context.drawImage(image, 0, 0);
    return [...context.getImageData(256, 256, 1, 1).data.slice(0, 3)];
  }, url);
  return { pixel, response: await response };
}

async function validator(response: Response) {
  return (await response.request().allHeaders())["if-none-match"];
}

test(
  "A cached Asset URL revalidates to the replaced picture",
  journeyTests,
  async ({ page }) => {
    test.setTimeout(120000);
    await withDisposableOwner(process.env, async (owner) => {
      const red = await sharp({
        create: { width: 512, height: 512, channels: 3, background: "#ff0000" },
      })
        .webp({ lossless: true })
        .toBuffer();
      const assetId = await attachProfilePicture(page, owner, red);

      const url = `/asset/assets/${assetId}`;
      // Finishing the background inspection changes the ETag of the same bytes.
      await expect
        .poll(
          async () => (await page.request.get(`${url}/metadata`)).status(),
          { timeout: 30000 },
        )
        .toBe(200);

      const initial = await displayed(page, url);
      expect(initial.pixel).toEqual([255, 0, 0]);
      expect(initial.response.status()).toBe(200);
      const etag = initial.response.headers().etag;
      expect(initial.response.headers()["cache-control"]).toBe("no-cache");
      expect(etag).toMatch(/^"/);

      // A new document reuses the cached bytes only after the origin confirms the validator.
      const unchanged = await displayed(page, url);
      expect(unchanged.pixel).toEqual([255, 0, 0]);
      expect(await validator(unchanged.response)).toBe(etag);
      expect(unchanged.response.headers().etag).toBe(etag);
      // Chromium reports a revalidated cache hit as 200; an origin 304 transfers no body.
      expect(
        (await unchanged.response.request().sizes()).responseBodySize,
      ).toBe(0);

      const blue = await sharp({
        create: { width: 512, height: 512, channels: 3, background: "#0000ff" },
      })
        .webp({ lossless: true })
        .toBuffer();
      const replacement = await propose(
        page,
        assetId,
        "replace-set",
        "1",
        blue,
      );
      expect(
        (
          await call(
            page,
            `/asset/assets/${assetId}/source-candidates/${replacement.candidateId}/accept`,
            { method: "POST", json: replacement.intent },
          )
        ).body,
      ).toMatchObject({ status: "accepted" });

      const replaced = await displayed(page, url);
      expect(await validator(replaced.response)).toBe(etag);
      expect(replaced.response.status()).toBe(200);
      expect(
        (await replaced.response.request().sizes()).responseBodySize,
      ).toBeGreaterThan(0);
      expect(replaced.response.headers().etag).not.toBe(etag);
      expect(replaced.pixel).toEqual([0, 0, 255]);
    });
  },
);
