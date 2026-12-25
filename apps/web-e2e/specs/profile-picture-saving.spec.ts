import { expect, type Page, type Route, test } from "@playwright/test";
import sharp from "sharp";

import { longPicture } from "../fixtures/profile-fitting.ts";
import { withDisposableOwner } from "../src/disposable-owner.ts";
import { attachProfilePicture, call, signIn } from "./owner-asset.ts";
import {
  applyPicture,
  choosePicture,
  observeUploads,
  openPictureEditor,
  ownerProfile,
  type PictureEditor,
  profilePicture,
  savedPicture,
} from "./picture-editing.ts";
import { journeyTests } from "./tags.ts";

test.use({ actionTimeout: 15000, storageState: { cookies: [], origins: [] } });

const colors = { red: "#ff0000", green: "#00ff00", blue: "#0000ff" };
type Color = keyof typeof colors;

const solid = (color: Color) =>
  sharp({
    create: {
      width: 512,
      height: 512,
      channels: 3,
      background: colors[color],
    },
  });
const webp = (color: Color) => solid(color).webp({ lossless: true }).toBuffer();
const file = async (color: Color) => ({
  name: `${color}.png`,
  mimeType: "image/png",
  buffer: await solid(color).png().toBuffer(),
});

function colorName([red, green, blue]: number[]) {
  if (red > 200 && green < 60 && blue < 60) return "red";
  if (green > 200 && red < 60 && blue < 60) return "green";
  if (blue > 200 && red < 60 && green < 60) return "blue";
  return `rgb(${red},${green},${blue})`;
}

/** What the page shows in the Profile's own slot: the Asset and the color it paints. */
async function expectShown(page: Page, assetId: unknown, color: Color) {
  await expect
    .poll(
      async () => {
        const shown = await profilePicture(page)
          .locator("img")
          .evaluateAll((images) =>
            images.map((image) => {
              if (!(image instanceof HTMLImageElement) || !image.naturalWidth)
                return null;
              const canvas = document.createElement("canvas");
              const context = canvas.getContext("2d");
              if (!context) throw new Error("Missing canvas");
              context.drawImage(image, 0, 0);
              return {
                path: new URL(image.currentSrc).pathname,
                pixel: [...context.getImageData(20, 20, 1, 1).data],
                visible: getComputedStyle(image).opacity === "1",
              };
            }),
          );
        return shown.map(
          (image) =>
            image?.visible && `${image.path} ${colorName(image.pixel)}`,
        );
      },
      { timeout: 30000 },
    )
    .toEqual([`/asset/assets/${String(assetId)} ${color}`]);
}

async function savedColor(page: Page, assetId: unknown) {
  const { channels } = await sharp(await savedPicture(page, assetId)).stats();
  return colorName(channels.map(({ mean }) => mean));
}

/** Holds matching requests or their responses until released. */
async function hold(
  page: Page,
  url: RegExp,
  matches: (route: Route) => boolean,
) {
  let release = () => {};
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  let reached = () => {};
  const held = new Promise<void>((resolve) => {
    reached = resolve;
  });
  await page.route(url, async (route) => {
    if (!matches(route)) return route.fallback();
    reached();
    await released;
    // The page may have cancelled the request while it was held.
    await route.continue().catch(() => undefined);
  });
  return { held, release };
}

const acceptance = /\/source-candidates\/[^/]+\/accept$/;
const bytes = /\/source-candidates\/[^/]+\/bytes$/;
const isPost = (route: Route) => route.request().method() === "POST";
const isPut = (route: Route) => route.request().method() === "PUT";

const settings = "/web/settings/profile";
const savedNotice = (page: Page) => page.getByText("Profile picture saved");

async function save(editor: PictureEditor, color: Color) {
  await choosePicture(editor, await file(color));
  await applyPicture(editor);
}

test(
  "A first picture is reported as saved only once the Profile has it",
  journeyTests,
  async ({ page, browser }) => {
    test.setTimeout(120000);
    await withDisposableOwner(process.env, async (owner) => {
      await signIn(page, owner);
      await page.goto(settings);
      let release = () => {};
      const released = new Promise<void>((resolve) => {
        release = resolve;
      });
      let confirmed = () => {};
      const confirmation = new Promise<void>((resolve) => {
        confirmed = resolve;
      });
      await page.route(/\/picture-attachments\/[^/]+$/, async (route) => {
        const response = await route.fetch();
        if ((await response.json()).state === "attached") {
          confirmed();
          await released;
        }
        await route.fulfill({ response });
      });
      const editor = await openPictureEditor(page);
      await save(editor, "red");
      await confirmation;
      await expect(editor.getByText("Saving picture…").first()).toBeVisible();
      await expect(savedNotice(page)).toHaveCount(0);
      release();
      await expect(savedNotice(page)).toBeVisible();
      await expect(editor).not.toBeVisible();

      const { pictureAssetId, handle } = await ownerProfile(page);
      expect(pictureAssetId).toMatch(/^asset_/);
      await expectShown(page, pictureAssetId, "red");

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
        await expectShown(publicPage, pictureAssetId, "red");
      } finally {
        await visitor.close();
      }
    });
  },
);

test(
  "A replaced picture shows at the same URL with browser caching enabled",
  journeyTests,
  async ({ page }) => {
    test.setTimeout(120000);
    await withDisposableOwner(process.env, async (owner) => {
      const assetId = await attachProfilePicture(
        page,
        owner,
        await webp("red"),
      );
      await page.goto(settings);
      await expectShown(page, assetId, "red");
      for (const color of ["green", "blue"] as const) {
        const editor = await openPictureEditor(page);
        await save(editor, color);
        await expect(editor).not.toBeVisible();
        await expectShown(page, assetId, color);
      }
      await page.reload();
      await expectShown(page, assetId, "blue");
      expect((await ownerProfile(page)).pictureAssetId).toBe(assetId);
    });
  },
);

test(
  "Two sessions that replace a picture at once keep the winner and the other edit",
  journeyTests,
  async ({ page }) => {
    test.setTimeout(120000);
    await withDisposableOwner(process.env, async (owner) => {
      const assetId = await attachProfilePicture(
        page,
        owner,
        await webp("red"),
      );
      const other = await page.context().newPage();
      await Promise.all([page.goto(settings), other.goto(settings)]);
      const [winner, loser] = await Promise.all([
        openPictureEditor(page),
        openPictureEditor(other),
      ]);
      const late = await hold(other, acceptance, isPost);
      await save(loser, "blue");
      await late.held;
      await save(winner, "green");
      await expect(winner).not.toBeVisible();
      late.release();

      await expect(loser.getByRole("alert")).toContainText(
        "Your Profile changed elsewhere. Review the latest saved picture",
      );
      await expect(
        loser.getByRole("img", { name: "Selected avatar", exact: true }),
      ).toBeVisible();
      await expect(savedNotice(other)).toHaveCount(0);
      expect(await savedColor(page, assetId)).toBe("green");

      await applyPicture(loser);
      await expect(loser).not.toBeVisible();
      await expectShown(other, assetId, "blue");
      expect(await savedColor(page, assetId)).toBe("blue");
    });
  },
);

test(
  "Editing the Biography during a replacement causes no conflict",
  journeyTests,
  async ({ page }) => {
    test.setTimeout(120000);
    await withDisposableOwner(process.env, async (owner) => {
      const assetId = await attachProfilePicture(
        page,
        owner,
        await webp("red"),
      );
      const other = await page.context().newPage();
      await Promise.all([page.goto(settings), other.goto(settings)]);
      const editor = await openPictureEditor(page);
      const pending = await hold(page, acceptance, isPost);
      await save(editor, "blue");
      await pending.held;

      await other
        .getByRole("button", { name: "Edit biography", exact: true })
        .click();
      const biography = other.getByRole("textbox", {
        name: "Biography Markdown",
        exact: true,
      });
      await biography.fill("Written during a picture save");
      await other
        .getByRole("button", { name: "Save biography", exact: true })
        .click();
      await expect(biography).not.toBeVisible();
      pending.release();

      await expect(editor).not.toBeVisible();
      await expectShown(page, assetId, "blue");
      expect(await ownerProfile(page)).toMatchObject({
        pictureAssetId: assetId,
        biographyMarkdown: "Written during a picture save",
      });
    });
  },
);

/** Saves a picture through User's old endpoint, which #1465 removes. */
async function saveToOldStorage(page: Page, picture: Buffer) {
  const { version } = await ownerProfile(page);
  return page.evaluate(
    async ({ base64, version }) => {
      const clerk: { session: { getToken(): Promise<string> } } = Reflect.get(
        window,
        "Clerk",
      );
      const body = new FormData();
      body.append("expectedVersion", String(version));
      body.append(
        "picture",
        new Blob([Uint8Array.from(atob(base64), (c) => c.charCodeAt(0))], {
          type: "image/webp",
        }),
        "old.webp",
      );
      const response = await fetch("/user/profile/me/picture", {
        method: "PUT",
        headers: { Authorization: `Bearer ${await clerk.session.getToken()}` },
        body,
      });
      if (!response.ok) throw new Error(`Old storage: HTTP ${response.status}`);
      return String((await response.json()).pictureAssetId);
    },
    { base64: picture.toString("base64"), version },
  );
}

test(
  "A picture in the old storage stays until a new one is saved",
  journeyTests,
  async ({ page }) => {
    test.setTimeout(120000);
    await withDisposableOwner(process.env, async (owner) => {
      await signIn(page, owner);
      const oldId = await saveToOldStorage(page, await webp("red"));
      expect(oldId).toMatch(/^pic_/);
      const oldUrl = `/asset/profile-pictures/${oldId}`;
      const oldStatus = async () => (await page.request.get(oldUrl)).status();
      await expect.poll(oldStatus, { timeout: 30000 }).toBe(200);

      await page.goto(settings);
      const editor = await openPictureEditor(page);
      await page.route(bytes, (route) => route.fulfill({ status: 503 }), {
        times: 1,
      });
      await save(editor, "blue");
      await expect(editor.getByRole("alert")).toBeVisible();
      expect((await ownerProfile(page)).pictureAssetId).toBe(oldId);
      expect(await oldStatus()).toBe(200);

      await applyPicture(editor);
      await expect(editor).not.toBeVisible();
      const { pictureAssetId } = await ownerProfile(page);
      expect(pictureAssetId).toMatch(/^asset_/);
      await expectShown(page, pictureAssetId, "blue");
      await expect.poll(oldStatus, { timeout: 30000 }).toBe(404);
    });
  },
);

/** Cancels a save while its picture is being uploaded, and checks that the edit is still there. */
async function cancelUpload(page: Page, editor: PictureEditor) {
  const upload = await hold(page, bytes, isPut);
  await applyPicture(editor);
  await upload.held;
  await editor
    .getByRole("button", { name: "Cancel saving picture", exact: true })
    .click();
  upload.release();
  await expect(
    editor.getByRole("button", { name: "Apply", exact: true }),
  ).toBeEnabled();
  await expect(
    editor.getByRole("img", { name: "Selected avatar", exact: true }),
  ).toBeVisible();
  await page.unroute(bytes);
}

test(
  "Cancelling at any step leaves the current picture unchanged",
  journeyTests,
  async ({ page }) => {
    test.setTimeout(120000);
    await withDisposableOwner(process.env, async (owner) => {
      await signIn(page, owner);
      await page.goto(settings);
      const attachments: string[] = [];
      page.on("response", async (response) => {
        const { pathname } = new URL(response.url());
        if (
          pathname.endsWith("/picture-attachments") &&
          response.request().method() === "POST"
        )
          attachments.push(String((await response.json()).attachmentId));
      });
      const cancel = (editor: PictureEditor) =>
        editor.getByRole("button", { name: "Cancel", exact: true }).click();

      // Without a current picture, cancelling also gives up the new Asset.
      let editor = await openPictureEditor(page);
      await choosePicture(editor, await file("green"));
      await cancelUpload(page, editor);
      expect(attachments).toHaveLength(1);
      expect(
        (
          await call(
            page,
            `/user/profile/me/picture-attachments/${attachments[0]}`,
          )
        ).body,
      ).toMatchObject({ state: "cancelled" });
      expect((await ownerProfile(page)).pictureAssetId).toBeNull();
      await applyPicture(editor);
      await expect(editor).not.toBeVisible();
      const { pictureAssetId } = await ownerProfile(page);
      await expectShown(page, pictureAssetId, "green");

      const sources = async () => {
        const { body } = await call(
          page,
          `/asset/assets/${String(pictureAssetId)}/sources`,
        );
        const candidates: unknown = body?.candidates;
        if (!Array.isArray(candidates)) throw new Error("Missing candidates");
        return {
          revision: body?.sourceSetRevision,
          unfinished: candidates.filter(({ status }) =>
            ["awaiting-bytes", "inspecting", "ready"].includes(status),
          ).length,
        };
      };
      const before = await sources();
      expect(before.unfinished).toBe(0);

      editor = await openPictureEditor(page);
      await cancel(editor);
      await expect(editor).not.toBeVisible();
      editor = await openPictureEditor(page);
      await choosePicture(editor, await file("blue"));
      await cancelUpload(page, editor);
      await page.keyboard.press("Escape");
      await expect(editor).not.toBeVisible();

      expect(await sources()).toEqual(before);
      expect(await savedColor(page, pictureAssetId)).toBe("green");
      await page.reload();
      await expectShown(page, pictureAssetId, "green");
    });
  },
);

test(
  "The editor follows a changed limit in Asset's policy",
  journeyTests,
  async ({ page }) => {
    test.setTimeout(120000);
    await withDisposableOwner(process.env, async (owner) => {
      const noise = {
        name: "noise.png",
        mimeType: "image/png",
        buffer: await sharp({
          create: {
            width: 512,
            height: 512,
            channels: 3,
            background: "#808080",
            noise: { type: "gaussian", mean: 128, sigma: 60 },
          },
        })
          .png()
          .toBuffer(),
      };
      const uploads = await observeUploads(page.context());
      await signIn(page, owner);
      await page.goto(settings);
      // Asset reads its limits when it starts, so the changed policy is played back here.
      const policy = "**/asset/asset-types/picture/policy";
      await page.route(policy, async (route) => {
        const response = await route.fetch();
        const json = await response.json();
        json.policy.admission.maxBytes = 40000;
        await route.fulfill({ response, json });
      });
      let editor = await openPictureEditor(page);
      await choosePicture(editor, noise);
      await applyPicture(editor);
      await expect(editor.getByRole("alert")).toContainText(
        "exceeds the 40,000 byte limit",
      );
      expect(uploads).toEqual([]);
      await editor.getByRole("button", { name: "Back", exact: true }).click();
      await page.keyboard.press("Escape");
      await expect(editor).not.toBeVisible();

      await page.unroute(policy);
      editor = await openPictureEditor(page);
      await choosePicture(editor, noise);
      await applyPicture(editor);
      await expect(editor).not.toBeVisible();
      expect(uploads[0].length).toBeGreaterThan(40000);
    });
  },
);

test(
  "A long animation is saved at a frame rate that Asset can display",
  journeyTests,
  async ({ page }) => {
    test.setTimeout(180000);
    await withDisposableOwner(process.env, async (owner) => {
      const picture = await longPicture();
      await signIn(page, owner);
      await page.goto(settings);
      const editor = await openPictureEditor(page);
      await choosePicture(editor, picture);
      await applyPicture(editor);
      await expect(editor).not.toBeVisible({ timeout: 90000 });
      const { pictureAssetId } = await ownerProfile(page);
      const saved = await sharp(await savedPicture(page, pictureAssetId), {
        animated: true,
      }).metadata();
      expect(saved.pages).toBeLessThanOrEqual(190);
      expect(saved.pages).toBeGreaterThan(100);
      expect(saved.delay?.reduce((total, delay) => total + delay, 0)).toBe(
        picture.duration,
      );
      const image = profilePicture(page).locator("img");
      await expect(image).toHaveCSS("opacity", "1", { timeout: 60000 });
      const shown = await page.request.get(
        await image.evaluate((element) =>
          element instanceof HTMLImageElement ? element.currentSrc : "",
        ),
      );
      expect(
        (await sharp(await shown.body(), { animated: true }).metadata()).pages,
      ).toBe(saved.pages);
    });
  },
);
