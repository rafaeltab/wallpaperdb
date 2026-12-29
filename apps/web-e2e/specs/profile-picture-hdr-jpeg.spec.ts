import { readFile } from "node:fs/promises";

import { expect, type Page, test } from "@playwright/test";

import { withDisposableOwner } from "../src/disposable-owner.ts";
import { attachProfilePicture, signIn } from "./owner-asset.ts";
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

const stored = (name: string) =>
  readFile(
    new URL(
      `../../asset/test/fixtures/gain-map/gainmap-${name}.jpg`,
      import.meta.url,
    ),
  );
const photo = (buffer: Buffer) => ({
  name: "photo.jpg",
  mimeType: "image/jpeg",
  buffer,
});
const secondPicture = (jpeg: Buffer) =>
  jpeg.lastIndexOf(Buffer.from([0xff, 0xd8, 0xff]));

/** Adds a location and a camera to the main picture, and moves the index to the gain map along. */
function withPrivateData(jpeg: Buffer) {
  const body = Buffer.from("PRIVATE-LOCATION 52.37 PRIVATE-CAMERA", "latin1");
  const comment = Buffer.concat([
    Buffer.from([0xff, 0xfe, 0, body.length + 2]),
    body,
  ]);
  // Before the tables, which follow the segments that describe the photo.
  const tables = jpeg.indexOf(Buffer.from([0xff, 0xdb]));
  const changed = Buffer.concat([
    jpeg.subarray(0, tables),
    comment,
    jpeg.subarray(tables),
  ]);
  const index = changed.indexOf("MPF\0", 0, "latin1") + 4;
  const base = secondPicture(changed);
  // The index lists each picture's size and the second one's offset from the index itself.
  changed.writeUInt32BE(base, index + 54);
  changed.writeUInt32BE(base - index, index + 74);
  return changed;
}

/** Stored a quarter turn away from how it displays, as by a phone held upright. */
function turned(jpeg: Buffer) {
  const field = jpeg.indexOf(Buffer.from("011200030000000100010000", "hex"));
  if (field < 0) throw new Error("Missing orientation");
  const changed = Buffer.from(jpeg);
  changed.writeUInt16BE(6, field + 8);
  return changed;
}

/** Mean colors of an 8 x 8 grid over the square of the photo that was framed, in SDR. */
const framedColors = (page: Page, jpeg: Buffer, moved: number) =>
  page.evaluate(
    async ({ base64, moved }) => {
      const image = new Image();
      image.src = `data:image/jpeg;base64,${base64}`;
      await image.decode();
      const { naturalWidth: width, naturalHeight: height } = image;
      const size = Math.min(width, height);
      const canvas = document.createElement("canvas");
      canvas.width = canvas.height = 128;
      const context = canvas.getContext("2d");
      if (!context) throw new Error("Missing canvas");
      const left = (width - size) / 2 - moved * size;
      const top = (height - size) / 2;
      context.drawImage(image, left, top, size, size, 0, 0, 128, 128);
      return [...context.getImageData(0, 0, 128, 128).data];
    },
    { base64: jpeg.toString("base64"), moved },
  );

const gridOf = (pixels: number[]) =>
  Array.from({ length: 64 * 3 }, (_, i) => {
    const channel = i % 3;
    const cell = Math.floor(i / 3);
    let sum = 0;
    for (let y = 0; y < 16; y++)
      for (let x = 0; x < 16; x++) {
        const row = Math.floor(cell / 8) * 16 + y;
        const column = (cell % 8) * 16 + x;
        sum += pixels[(row * 128 + column) * 4 + channel] ?? 0;
      }
    return sum / 256;
  });

/** The Profile's own slot paints the framed square from an SDR picture. */
async function expectPaintedSdr(page: Page, assetId: unknown, sdr: number[]) {
  const image = profilePicture(page).locator("img");
  const expected = gridOf(sdr);
  await expect
    .poll(
      async () => {
        const painted = await image.evaluateAll(([element]) => {
          if (!(element instanceof HTMLImageElement) || !element.naturalWidth)
            return null;
          if (getComputedStyle(element).opacity !== "1") return null;
          const canvas = document.createElement("canvas");
          canvas.width = canvas.height = 128;
          const context = canvas.getContext("2d");
          if (!context) throw new Error("Missing canvas");
          context.drawImage(element, 0, 0, 128, 128);
          return [...context.getImageData(0, 0, 128, 128).data];
        });
        if (!painted) return 255;
        const differences = gridOf(painted).map((value, i) =>
          Math.abs(value - (expected[i] ?? 0)),
        );
        return Math.max(...differences);
      },
      { timeout: 30000 },
    )
    .toBeLessThan(12);
  const source = await image.evaluate((element) =>
    element instanceof HTMLImageElement ? element.currentSrc : "",
  );
  expect(new URL(source).pathname).toBe(`/asset/assets/${String(assetId)}`);
  const shown = await page.request.get(source);
  expect(shown.headers()["content-type"]).toBe("image/webp");
}

/** Asset keeps a 512 x 512 JPEG with a gain map, and nothing private from the photo. */
async function expectSavedHdr(page: Page, assetId: unknown) {
  const saved = await savedPicture(page, assetId);
  const map = secondPicture(saved);
  expect(map).toBeGreaterThan(0);
  for (const picture of [saved.subarray(0, map), saved.subarray(map)]) {
    const frame = picture.indexOf(Buffer.from([0xff, 0xc0]));
    expect([
      picture.readUInt16BE(frame + 5),
      picture.readUInt16BE(frame + 7),
    ]).toEqual([512, 512]);
    expect(picture.includes("urn:iso:std:iso:ts:21496:-1")).toBe(true);
  }
  for (const text of ["PRIVATE", "Exif", "GPS", "Apple"])
    expect([text, saved.includes(text)]).toEqual([text, false]);
}

test(
  "HDR photos from Android and from older and newer iPhones are saved in HDR as framed and shown in SDR",
  journeyTests,
  async ({ page }) => {
    test.setTimeout(240000);
    const photos = [
      { phone: "Android", file: await stored("android-iso"), moved: 0 },
      {
        phone: "older iPhone",
        file: turned(await stored("apple-old")),
        moved: 0.1,
      },
      { phone: "newer iPhone", file: await stored("apple-new"), moved: 0 },
    ];
    await withDisposableOwner(process.env, async (owner) => {
      await signIn(page, owner);
      await page.goto(settings);
      for (const { phone, file, moved } of photos)
        await test.step(phone, async () => {
          const original = withPrivateData(file);
          expect(original.includes("PRIVATE-LOCATION")).toBe(true);
          const editor = await openPictureEditor(page);
          await choosePicture(editor, photo(original));
          await expect(
            editor.getByText(/^This is an HDR picture\. Its brightness/),
          ).toBeVisible();
          // One key press moves the picture a tenth of the crop to the right.
          if (moved)
            await editor
              .getByRole("group", { name: "Picture crop" })
              .press("ArrowRight");
          await applyPicture(editor);
          await expect(editor).not.toBeVisible({ timeout: 45000 });
          const { pictureAssetId } = await ownerProfile(page);
          expect(pictureAssetId).toMatch(/^asset_/);
          await expectPaintedSdr(
            page,
            pictureAssetId,
            await framedColors(page, original, moved),
          );
          await expectSavedHdr(page, pictureAssetId);
        });
    });
  },
);

test(
  "A photo with a missing, contradictory or damaged gain map is refused and keeps the edit and the current picture",
  journeyTests,
  async ({ page }) => {
    test.setTimeout(120000);
    const file = await stored("apple-new");
    const missing = Buffer.from(file).fill(0, secondPicture(file));
    const contradictory = Buffer.from(
      file
        .toString("latin1")
        .replace(">131072<", ">999999<")
        .replace("4.532783", "0.000000"),
      "latin1",
    );
    const damaged = Buffer.from(file);
    damaged.fill(0, damaged.length - 4000, damaged.length - 2);
    await withDisposableOwner(process.env, async (owner) => {
      const assetId = await attachProfilePicture(
        page,
        owner,
        await webp("red"),
      );
      await page.goto(settings);
      const editor = await openPictureEditor(page);
      await choosePicture(editor, photo(file));
      const zoom = editor.getByRole("slider", { name: "Zoom" });
      await zoom.fill("1.5");
      await editor
        .getByLabel("Choose picture", { exact: true })
        .setInputFiles(photo(missing));
      await expect(editor.getByRole("alert")).toContainText(
        "Unable to tell whether this picture is HDR",
      );
      await expect(zoom).toHaveValue("1.5");
      // Asset reads the gain map itself, so it finds these when saving.
      for (const { refused, message } of [
        {
          refused: contradictory,
          message: "The format or HDR data of this picture is not supported",
        },
        {
          refused: damaged,
          message: "This picture is damaged and cannot be saved",
        },
      ]) {
        await choosePicture(editor, photo(refused));
        await expect(zoom).toHaveValue("1");
        await zoom.fill("1.5");
        await applyPicture(editor);
        await expect(editor.getByRole("alert")).toContainText(message, {
          timeout: 45000,
        });
        await expect(zoom).toHaveValue("1.5");
      }
      expect(await savedColor(page, assetId)).toBe("red");
    });
  },
);
