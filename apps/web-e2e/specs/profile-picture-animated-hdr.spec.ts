import { readFile } from "node:fs/promises";

import { expect, type Page, test } from "@playwright/test";
import sharp from "sharp";

import { withDisposableOwner } from "../src/disposable-owner.ts";
import { attachProfilePicture, call } from "./owner-asset.ts";
import {
  applyPicture,
  choosePicture,
  openPictureEditor,
  ownerProfile,
  profilePicture,
  savedColor,
  savedPicture,
  settings,
  webp,
} from "./picture-editing.ts";
import { journeyTests } from "./tags.ts";

test.use({ actionTimeout: 15000, storageState: { cookies: [], origins: [] } });

/** 600 x 400 PQ, played three times. The bottom half is half transparent. In every frame the four
 * quarters take the next of red, green, blue and gray. */
const animatedPq = async () => ({
  name: "profile-animated-pq.avif",
  mimeType: "image/avif",
  buffer: await readFile(
    new URL("../fixtures/profile-animated-pq.avif", import.meta.url),
  ),
});
const timing = { delaysMs: [300, 500, 200, 800], plays: 3 };
const crops = /\/source-candidates\/[^/]+\/crop$/;

/** Every frame duration in milliseconds as the color track of an image sequence states it. */
function frameDelays(avif: Buffer) {
  expect(avif.toString("latin1", 4, 12)).toBe("ftypavis");
  const scale = avif.readUInt32BE(avif.indexOf("mdhd") + 24);
  const table = avif.indexOf("stts") + 8;
  return Array.from({ length: avif.readUInt32BE(table) }, (_, entry) => {
    const at = table + 4 + entry * 8;
    const delay = (avif.readUInt32BE(at + 4) * 1000) / scale;
    return Array.from({ length: avif.readUInt32BE(at) }, () => delay);
  }).flat();
}

const candidates = async (page: Page, assetId: string) => {
  const { body } = await call(page, `/asset/assets/${assetId}/sources`);
  if (!Array.isArray(body?.candidates)) throw new Error("Missing candidates");
  return body.candidates.map(({ status }) => status).sort();
};

test(
  "An animated HDR picture is saved in HDR with its timing and transparency, and shown animated in SDR",
  journeyTests,
  async ({ page }) => {
    test.setTimeout(180000);
    await withDisposableOwner(process.env, async (owner) => {
      const assetId = await attachProfilePicture(
        page,
        owner,
        await webp("red"),
      );
      await page.goto(settings);
      const editor = await openPictureEditor(page);
      const original = await animatedPq();
      expect(frameDelays(original.buffer)).toEqual(timing.delaysMs);
      await choosePicture(editor, original);

      const cropping = page.waitForRequest(crops);
      await applyPicture(editor);
      await cropping;
      await editor
        .getByRole("button", { name: "Cancel saving picture", exact: true })
        .click();
      await expect
        .poll(() => candidates(page, assetId))
        .toEqual(["accepted", "cancelled"]);
      expect(await savedColor(page, assetId)).toBe("red");
      await expect(
        editor.getByRole("img", { name: "Selected avatar", exact: true }),
      ).toBeVisible();

      await applyPicture(editor);
      await expect(editor).not.toBeVisible({ timeout: 60000 });
      expect((await ownerProfile(page)).pictureAssetId).toBe(assetId);

      const saved = await savedPicture(page, assetId);
      expect(frameDelays(saved)).toEqual(timing.delaysMs);
      expect(saved.readUInt16BE(saved.indexOf("nclx") + 6)).toBe(16);
      expect(saved.includes("HDR-FIXTURE-PRIVATE")).toBe(false);

      const image = profilePicture(page).locator("img");
      let source = "";
      await expect
        .poll(
          async () => {
            source = await image
              .evaluate((element) =>
                element instanceof HTMLImageElement && element.naturalWidth
                  ? element.currentSrc
                  : "",
              )
              .catch(() => "");
            if (!source) return null;
            const shown = await page.request.get(source);
            if (!shown.ok()) return null;
            const { format, pages, delay, loop } = await sharp(
              await shown.body(),
            ).metadata();
            return { format, pages, delay, loop };
          },
          { timeout: 60000 },
        )
        .toEqual({
          format: "webp",
          pages: 4,
          delay: timing.delaysMs,
          loop: timing.plays,
        });
      expect(new URL(source).pathname).toBe(`/asset/assets/${assetId}`);

      const bytes = await (await page.request.get(source)).body();
      const painted = [];
      for (let frame = 0; frame < timing.delaysMs.length; frame++) {
        const { data, info } = await sharp(bytes, { page: frame })
          .ensureAlpha()
          .raw()
          .toBuffer({ resolveWithObject: true });
        const at = (x: number, y: number) => {
          const offset =
            (Math.floor(y * info.height) * info.width +
              Math.floor(x * info.width)) *
            4;
          const [red, green, blue, alpha] = data.subarray(offset, offset + 4);
          const strongest = Math.max(red, green, blue);
          const color =
            strongest - Math.min(red, green, blue) < 20
              ? "gray"
              : strongest === red
                ? "red"
                : strongest === green
                  ? "green"
                  : "blue";
          return `${color} ${Math.round((alpha / 255) * 10) / 10}`;
        };
        painted.push([
          at(0.25, 0.25),
          at(0.75, 0.25),
          at(0.25, 0.75),
          at(0.75, 0.75),
        ]);
      }
      expect(painted).toEqual([
        ["red 1", "green 1", "blue 0.5", "gray 0.5"],
        ["green 1", "blue 1", "gray 0.5", "red 0.5"],
        ["blue 1", "gray 1", "red 0.5", "green 0.5"],
        ["gray 1", "red 1", "green 0.5", "blue 0.5"],
      ]);
    });
  },
);
