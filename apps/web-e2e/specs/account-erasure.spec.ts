import { expect, type Page, test } from "@playwright/test";

import { withDisposableOwner } from "../src/disposable-owner.ts";
import { plainPicture } from "./catalogue-wallpaper.ts";
import { call } from "./owner-asset.ts";
import { journeyTests } from "./tags.ts";

test.use({ actionTimeout: 15000, storageState: { cookies: [], origins: [] } });

async function profileInCatalogue(page: Page, profileId: string) {
  const response = await page.request.post("/gateway/graphql", {
    data: {
      query: "query($id:ID!){profile(id:$id){id}}",
      variables: { id: profileId },
    },
  });
  expect(response.ok()).toBe(true);
  const body = await response.json();
  expect(body.errors).toBeUndefined();
  return body.data.profile !== null;
}

async function contributeWallpaper(page: Page) {
  await page.goto("/web/upload");
  await expect(page.getByTestId("upload-page")).toBeVisible();
  const created = page.waitForResponse(
    (response) =>
      response.url().endsWith("/wallpaper/wallpapers") &&
      response.request().method() === "POST" &&
      response.status() === 202,
  );
  await page.getByTestId("file-input").setInputFiles({
    name: "account-erasure.png",
    mimeType: "image/png",
    buffer: await plainPicture("#336699", { width: 320, height: 180 }),
  });
  const { wallpaperId } = await (await created).json();
  await expect(page.getByTestId("upload-progress-status")).toHaveText(
    "Upload complete",
    { timeout: 60000 },
  );
  return `/wallpaper/wallpapers/${String(wallpaperId)}`;
}

test(
  "Account deletion removes the Profile and contributed Wallpaper, and its receipt works signed out",
  journeyTests,
  async ({ page, browser }) => {
    test.setTimeout(240000);
    await withDisposableOwner(process.env, async ({ id, email, password }) => {
      await page.goto("/web/sign-in");
      await page.getByTestId("sign-in-email-input").fill(email);
      await page.getByTestId("sign-in-password-input").fill(password);
      await page.getByTestId("sign-in-submit-button").click();
      await expect(page).not.toHaveURL(/\/sign-in(?:\?|$)/);
      const wallpaper = await contributeWallpaper(page);
      expect((await call(page, wallpaper)).body?.state).toBe("published");
      await expect
        .poll(() => profileInCatalogue(page, id), { timeout: 30000 })
        .toBe(true);

      await page.goto("/web/settings/profile");
      await page
        .getByRole("button", { name: "Delete account", exact: true })
        .click();
      const dialog = page.getByRole("alertdialog", {
        name: "Delete your account?",
      });
      await dialog.getByRole("textbox").fill("delete my account");

      // Wallpaper still accepts this short-lived token after Clerk deleted the User, so it can
      // tell a deleted Wallpaper from a refused session.
      let ownerToken = "";
      const requests: { url: string; referer: string }[] = [];
      page.on("request", (request) => {
        const authorization = request.headers().authorization;
        if (request.url().endsWith("/user/profile/me/erasure"))
          ownerToken = authorization ?? "";
        // Vite's development server inlines styles, and Chromium ignores the page's referrer
        // policy for their fonts. They go to the server that already received the address.
        const inlinedFont =
          request.resourceType() === "font" &&
          new URL(request.url()).pathname.startsWith("/web/@fs/");
        requests.push({
          url: request.url(),
          referer: inlinedFont ? "" : (request.headers().referer ?? ""),
        });
      });
      await dialog
        .getByRole("button", { name: "Delete my account", exact: true })
        .click();
      await expect(page).toHaveURL(/\/web\/erasure-status\/[\w-]{43}$/);
      const receiptUrl = page.url();
      const token = receiptUrl.slice(receiptUrl.lastIndexOf("/") + 1);
      await expect(
        page.getByRole("textbox", { name: "Keep this link", exact: true }),
      ).toHaveValue(receiptUrl);

      await expect
        .poll(
          async () =>
            (
              await page.request.get(wallpaper, {
                headers: { Authorization: ownerToken },
              })
            ).status(),
          { timeout: 45000, intervals: [500] },
        )
        .toBe(404);
      await expect
        .poll(() => profileInCatalogue(page, id), { timeout: 30000 })
        .toBe(false);

      // The same document follows the erasure to its end, although the session is gone by then.
      await expect(
        page.getByRole("heading", { name: "Deletion completed" }),
      ).toBeVisible({ timeout: 90000 });
      await expect(page.getByText("1 Wallpaper deleted.")).toBeVisible();
      await expect(page).toHaveURL(receiptUrl);

      // Only the receipt itself and User learn the token, and Clerk never runs beside it.
      const receiptPath = new URL(receiptUrl).pathname;
      const leaks = requests.filter(
        ({ url, referer }) =>
          referer.includes(token) ||
          (url.includes(token) &&
            ![receiptPath, `/user/erasure-status/${token}`].includes(
              new URL(url).pathname,
            )),
      );
      expect(leaks).toEqual([]);
      const opened = requests.findIndex(({ url }) => url === receiptUrl);
      expect(opened).toBeGreaterThan(-1);
      const { origin } = new URL(receiptUrl);
      expect(
        requests
          .slice(opened)
          .map(({ url }) => url)
          .filter((url) => /^https?:/.test(url) && !url.startsWith(origin)),
      ).toEqual([]);

      const settings = await page.context().newPage();
      await settings.goto("/web/settings/profile");
      await expect(
        settings.getByText("Sign in to edit your Profile"),
      ).toBeVisible({ timeout: 30000 });

      const anonymous = await browser.newContext({
        storageState: { cookies: [], origins: [] },
      });
      try {
        const visitor = await anonymous.newPage();
        await visitor.goto(receiptUrl);
        await expect(
          visitor.getByRole("heading", { name: "Deletion completed" }),
        ).toBeVisible();
        // Another well-formed token, so that User's own answer decides.
        const other = `${token.startsWith("A") ? "B" : "A"}${token.slice(1)}`;
        await visitor.goto(receiptUrl.replace(token, other));
        await expect(
          visitor.getByRole("heading", {
            name: "This receipt isn't available",
          }),
        ).toBeVisible();
      } finally {
        await anonymous.close();
      }
    });
  },
);
