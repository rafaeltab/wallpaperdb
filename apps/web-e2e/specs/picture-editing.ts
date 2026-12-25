import { type BrowserContext, expect, type Page } from "@playwright/test";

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
