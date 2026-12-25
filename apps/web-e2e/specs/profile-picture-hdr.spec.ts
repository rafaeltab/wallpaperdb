import { readFile } from "node:fs/promises";

import { expect, type Page, test } from "@playwright/test";

import { withDisposableOwner } from "../src/disposable-owner.ts";
import { attachProfilePicture, call, signIn } from "./owner-asset.ts";
import {
  applyPicture,
  choosePicture,
  expectShown,
  hold,
  isPost,
  openPictureEditor,
  ownerProfile,
  type PictureEditor,
  profilePicture,
  savedPicture,
  settings,
  webp,
} from "./picture-editing.ts";
import { journeyTests } from "./tags.ts";

test.use({ actionTimeout: 15000, storageState: { cookies: [], origins: [] } });

/** 600 x 400 as displayed: red and green above blue and gray. Both carry private metadata. */
const picture = async (name: string) => ({
  name,
  mimeType: "image/avif",
  buffer: await readFile(new URL(`../fixtures/${name}`, import.meta.url)),
});
const pq = () => picture("profile-pq.avif");
/** Stored with a quarter turn and a mirror. */
const hlg = () => picture("profile-hlg-turned.avif");
const crops = /\/source-candidates\/[^/]+\/crop$/;

/** What the page paints on a 6 x 2 grid in the Profile's own slot. */
async function expectPainted(page: Page, assetId: unknown, rows: string[]) {
  const image = profilePicture(page).locator("img");
  await expect
    .poll(
      () =>
        image.evaluateAll(([element]) => {
          if (!(element instanceof HTMLImageElement) || !element.naturalWidth)
            return null;
          if (getComputedStyle(element).opacity !== "1") return null;
          const canvas = document.createElement("canvas");
          canvas.width = canvas.height = 120;
          const context = canvas.getContext("2d");
          if (!context) throw new Error("Missing canvas");
          context.drawImage(element, 0, 0, 120, 120);
          return [30, 90].map((y) =>
            [10, 30, 50, 70, 90, 110]
              .map((x) => {
                const [red, green, blue] = context.getImageData(
                  x,
                  y,
                  1,
                  1,
                ).data;
                const strongest = Math.max(red, green, blue);
                if (strongest - Math.min(red, green, blue) < 20) return "-";
                return strongest === red
                  ? "r"
                  : strongest === green
                    ? "g"
                    : "b";
              })
              .join(""),
          );
        }),
      { timeout: 30000 },
    )
    .toEqual(rows);
  const source = await image.evaluate((element) =>
    element instanceof HTMLImageElement ? element.currentSrc : "",
  );
  expect(new URL(source).pathname).toBe(`/asset/assets/${String(assetId)}`);
  const shown = await page.request.get(source);
  expect(shown.headers()["content-type"]).toBe("image/webp");
}

/** Asset keeps a 512 x 512 HDR AVIF without the private metadata of the original. */
async function expectSavedHdr(page: Page, assetId: unknown, transfer: number) {
  const saved = await savedPicture(page, assetId);
  expect(saved.toString("latin1", 4, 12)).toBe("ftypavif");
  const size = saved.indexOf("ispe") + 8;
  expect([saved.readUInt32BE(size), saved.readUInt32BE(size + 4)]).toEqual([
    512, 512,
  ]);
  expect(saved.readUInt16BE(saved.indexOf("nclx") + 6)).toBe(transfer);
  expect(saved.includes("HDR-FIXTURE-PRIVATE")).toBe(false);
}

const saved = async (editor: PictureEditor) => {
  await applyPicture(editor);
  await expect(editor).not.toBeVisible({ timeout: 30000 });
};

const formats = {
  PQ: { file: pq, transfer: 16 },
  HLG: { file: hlg, transfer: 18 },
};
for (const [first, next] of [
  ["PQ", "HLG"],
  ["HLG", "PQ"],
] as const)
  test(
    `A first ${first} picture and its ${next} replacement are saved in HDR as framed and shown in SDR`,
    journeyTests,
    async ({ page, browser }) => {
      test.setTimeout(180000);
      await withDisposableOwner(process.env, async (owner) => {
        await signIn(page, owner);
        await page.goto(settings);
        let editor = await openPictureEditor(page);
        await choosePicture(editor, await formats[first].file());
        await expect(
          editor.getByText(/^This is an HDR picture\. Its brightness/),
        ).toBeVisible();
        await saved(editor);
        const { pictureAssetId, handle } = await ownerProfile(page);
        expect(pictureAssetId).toMatch(/^asset_/);
        await expectPainted(page, pictureAssetId, ["rrrggg", "bbb---"]);
        await expectSavedHdr(page, pictureAssetId, formats[first].transfer);

        editor = await openPictureEditor(page);
        await choosePicture(editor, await formats[next].file());
        const crop = editor.getByRole("group", { name: "Picture crop" });
        // Each key moves the crop by a tenth of its size, until it reaches the left edge.
        for (let presses = 0; presses < 4; presses++)
          await crop.press("ArrowLeft");
        await saved(editor);
        expect((await ownerProfile(page)).pictureAssetId).toBe(pictureAssetId);
        await expectPainted(page, pictureAssetId, ["rrrrgg", "bbbb--"]);
        await expectSavedHdr(page, pictureAssetId, formats[next].transfer);

        const visitor = await browser.newContext({
          storageState: { cookies: [], origins: [] },
        });
        try {
          const publicPage = await visitor.newPage();
          await expect(async () => {
            await publicPage.goto(`/web/profiles/@${String(handle)}`);
            await expect(profilePicture(publicPage).locator("img")).toHaveCount(
              1,
              { timeout: 2000 },
            );
          }).toPass({ timeout: 30000 });
          await expectPainted(publicPage, pictureAssetId, ["rrrrgg", "bbbb--"]);
        } finally {
          await visitor.close();
        }
      });
    },
  );

test(
  "A crop that is refused or cancelled keeps the edit and the current picture",
  journeyTests,
  async ({ page }) => {
    test.setTimeout(120000);
    await withDisposableOwner(process.env, async (owner) => {
      const assetId = await attachProfilePicture(
        page,
        owner,
        await webp("red"),
      );
      const candidates = async () => {
        const { body } = await call(page, `/asset/assets/${assetId}/sources`);
        if (!Array.isArray(body?.candidates))
          throw new Error("Missing candidates");
        return body.candidates.map(({ status }) => status).sort();
      };
      await page.goto(settings);
      const editor = await openPictureEditor(page);
      await choosePicture(editor, await pq());
      const zoom = editor.getByRole("slider", { name: "Zoom" });
      await zoom.fill("1.5");
      const refuse = (reason: string) =>
        page.route(crops, (route) =>
          route.fulfill({
            status: 503,
            contentType: "application/problem+json",
            json: { type: `https://wallpaperdb.test/problems/${reason}.md` },
          }),
        );
      await refuse("processing-busy");
      await applyPicture(editor);
      await expect(editor.getByRole("alert")).toContainText(
        "Other pictures are being processed right now",
      );
      await expect(zoom).toHaveValue("1.5");
      await page.unroute(crops);

      const crop = await hold(page, crops, isPost);
      await applyPicture(editor);
      await crop.held;
      await editor
        .getByRole("button", { name: "Cancel saving picture", exact: true })
        .click();
      crop.release();
      await expect(
        editor.getByRole("button", { name: /^(Apply|Retry)$/ }),
      ).toBeEnabled();
      await expect(zoom).toHaveValue("1.5");
      await expect
        .poll(candidates)
        .toEqual(["accepted", "cancelled", "cancelled"]);
      await expectShown(page, assetId, "red");
      await page.unroute(crops);

      await saved(editor);
      await expectPainted(page, assetId, ["rrrggg", "bbb---"]);
    });
  },
);
