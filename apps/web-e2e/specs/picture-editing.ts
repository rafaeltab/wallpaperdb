import {
  type BrowserContext,
  expect,
  type Page,
  type Route,
} from "@playwright/test";
import sharp from "sharp";

import { call } from "./owner-asset.ts";

export type PictureFile = { name: string; mimeType: string; buffer: Buffer };

/** Opens the picture editor once Asset's rules and the saved picture have loaded. */
export async function openPictureEditor(page: Page) {
  await page
    .getByRole("button", { name: "Edit profile picture", exact: true })
    .click();
  const dialog = page.getByRole("dialog", {
    name: "Profile picture",
    exact: true,
  });
  await expect(
    dialog.getByLabel("Choose picture", { exact: true }),
  ).toBeEnabled();
  return dialog;
}

export type PictureEditor = Awaited<ReturnType<typeof openPictureEditor>>;

export async function choosePicture(
  editor: PictureEditor,
  picture: PictureFile,
) {
  await editor
    .getByLabel("Choose picture", { exact: true })
    .setInputFiles(picture);
  await expect(
    editor.getByRole("img", { name: "Selected avatar", exact: true }),
  ).toBeVisible();
}

export const applyPicture = (editor: PictureEditor) =>
  editor.getByRole("button", { name: /^(Apply|Retry)$/ }).click();

export const profilePicture = (page: Page) =>
  page
    .getByRole("main")
    .last()
    .getByRole("img", { name: /'s profile picture$/ })
    .first();

/** Records the bytes of every picture this context uploads to Asset. */
export async function observeUploads(context: BrowserContext) {
  const uploads: Buffer[] = [];
  // Playwright does not expose Blob bodies. Base64 keeps its traces small.
  await context.exposeFunction("observePictureUpload", (base64: string) => {
    uploads.push(Buffer.from(base64, "base64"));
  });
  await context.addInitScript(() => {
    const send = window.fetch.bind(window);
    window.fetch = async (input, options) => {
      const url = input instanceof Request ? input.url : String(input);
      if (/\/source-candidates\/[^/]+\/bytes$/.test(url)) {
        const picture = options?.body;
        if (!(picture instanceof Blob)) throw new Error("Expected a Blob");
        const observe: (base64: string) => Promise<void> = Reflect.get(
          window,
          "observePictureUpload",
        );
        const dataUrl = await new Promise<string>((resolve, reject) => {
          const reader = new FileReader();
          reader.onload = () => resolve(String(reader.result));
          reader.onerror = () => reject(reader.error);
          reader.readAsDataURL(picture);
        });
        await observe(dataUrl.slice(dataUrl.indexOf(",") + 1));
      }
      return send(input, options);
    };
  });
  return uploads;
}

export async function ownerProfile(page: Page) {
  const { body } = await call(page, "/user/profile/me/ensure", {
    method: "POST",
  });
  if (!body) throw new Error("Missing owner Profile");
  return body;
}

/** The picture anyone gets for an Asset: its saved Source, without conversion. */
export async function savedPicture(page: Page, assetId: unknown) {
  const response = await page.request.get(`/asset/assets/${String(assetId)}`);
  expect(response.status()).toBe(200);
  return response.body();
}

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
export const webp = (color: Color) =>
  solid(color).webp({ lossless: true }).toBuffer();
export const pngFile = async (color: Color) => ({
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

/** The color of the picture that Asset keeps, whatever a page shows. */
export async function savedColor(page: Page, assetId: unknown) {
  const { channels } = await sharp(await savedPicture(page, assetId)).stats();
  return colorName(channels.map(({ mean }) => mean));
}

/** What the page shows in the Profile's own slot: the Asset and the color it paints. */
export async function expectShown(page: Page, assetId: unknown, color: Color) {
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

export async function hold(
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

/** The request that asks Asset to accept an uploaded picture. */
export const acceptance = /\/source-candidates\/[^/]+\/accept$/;
export const isPost = (route: Route) => route.request().method() === "POST";

export const settings = "/web/settings/profile";
export const savedNotice = (page: Page) =>
  page.getByText("Profile picture saved");

export async function save(editor: PictureEditor, color: Color) {
  await choosePicture(editor, await pngFile(color));
  await applyPicture(editor);
}

/** Chooses the generated avatar, if the Profile has a picture. */
export async function removePicture(page: Page) {
  await page
    .getByRole("button", { name: "Edit profile picture", exact: true })
    .click();
  const dialog = page.getByRole("dialog", {
    name: "Profile picture",
    exact: true,
  });
  await expect(dialog).toBeVisible();
  const remove = dialog.getByRole("button", {
    name: "Reset",
    exact: true,
  });
  if (!(await remove.count())) {
    await page.keyboard.press("Escape");
    return;
  }
  await remove.click();
  const confirmation = page.getByRole("alertdialog", {
    name: "Use a generated avatar?",
    exact: true,
  });
  const removed = page.waitForResponse(
    (response) =>
      response.url().endsWith("/user/profile/me/picture") &&
      response.request().method() === "DELETE",
  );
  await confirmation
    .getByRole("button", { name: "Use generated avatar", exact: true })
    .click();
  const response = await removed;
  expect(response.ok()).toBe(true);
  await expect(dialog).not.toBeVisible();
  expect((await response.json()).pictureAssetId).toBeNull();
}

/** The avatar of a Profile without a picture, instead of a picture that failed to load. */
export async function expectGeneratedAvatar(
  page: Page,
  wait?: { timeout: number },
) {
  const avatar = profilePicture(page);
  await expect(avatar).toHaveText(/\S/, wait);
  await expect(avatar.locator("img")).toHaveCount(0, wait);
  await expect(avatar).toHaveAccessibleDescription("", wait);
}
