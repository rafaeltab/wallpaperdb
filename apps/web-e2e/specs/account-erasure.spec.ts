import { type Browser, expect, type Page, test } from "@playwright/test";

import { withDisposableOwner } from "../src/disposable-owner.ts";
import {
  type PublishedWallpaper,
  plainPicture,
  shown,
  uploadWallpaper,
} from "./catalogue-wallpaper.ts";
import { signIn } from "./owner-asset.ts";
import { journeyTests } from "./tags.ts";

const signedOut = { storageState: { cookies: [], origins: [] } };
test.use({ actionTimeout: 15000, ...signedOut });

async function catalogue(
  page: Page,
  query: string,
  variables: Record<string, unknown>,
) {
  const response = await page.request.post("/gateway/graphql", {
    data: { query, variables },
  });
  expect(response.ok()).toBe(true);
  const body = await response.json();
  expect(body.errors).toBeUndefined();
  return body.data;
}

async function profileInCatalogue(page: Page, id: string) {
  const { profile } = await catalogue(
    page,
    "query($id:ID!){profile(id:$id){id}}",
    { id },
  );
  return profile !== null;
}

/** Every Wallpaper that a search without filters finds. */
async function searchResults(page: Page) {
  const found: string[] = [];
  let after: string | null = null;
  do {
    const { searchWallpapers } = await catalogue(
      page,
      "query($after:String){searchWallpapers(first:20,after:$after){edges{node{wallpaperId}} pageInfo{hasNextPage endCursor}}}",
      { after },
    );
    for (const { node } of searchWallpapers.edges) found.push(node.wallpaperId);
    const { hasNextPage, endCursor } = searchWallpapers.pageInfo;
    after = hasNextPage ? endCursor : null;
  } while (after);
  return found;
}

type ShownWallpaper = PublishedWallpaper & {
  readonly profileId: string;
  readonly image: string;
};

/** What the Catalogue and Asset answer a visitor who has seen this Wallpaper before. */
async function publicState(
  visitor: Page,
  { wallpaperId, assetId, image }: ShownWallpaper,
) {
  const { getWallpaper } = await catalogue(
    visitor,
    "query($id:ID!){getWallpaper(wallpaperId:$id){wallpaperId}}",
    { id: wallpaperId },
  );
  // The browser's own fetch, so that its cached copy of the image takes part.
  const status = (url: string) =>
    visitor.evaluate(async (address) => (await fetch(address)).status, url);
  return {
    searched: (await searchResults(visitor)).includes(wallpaperId),
    details: getWallpaper !== null,
    image: await status(image),
    original: await status(`/asset/assets/${assetId}`),
  };
}

const available = { searched: true, details: true, image: 200, original: 200 };
const removed = { searched: false, details: false, image: 404, original: 404 };

const gallery = (profileId: string) => `/web/?profileId=${profileId}`;
const cardOf = (page: Page, { wallpaperId }: PublishedWallpaper) =>
  page.getByRole("button", { name: `Wallpaper ${wallpaperId}`, exact: true });

/** Waits until a visitor sees the Wallpaper in its contributor's gallery. */
async function shownInGallery(
  visitor: Page,
  profileId: string,
  wallpaper: PublishedWallpaper,
): Promise<ShownWallpaper> {
  let image = "";
  await expect(async () => {
    await visitor.goto(gallery(profileId));
    image = (await shown(cardOf(visitor, wallpaper))).url;
    // Until Asset has inspected the upload, the card shows the original instead.
    expect(image).toContain(`/asset/assets/${wallpaper.assetId}?`);
  }).toPass({ timeout: 90000 });
  return { ...wallpaper, profileId, image };
}

/** Runs beside a Wallpaper that another User contributed and a signed-out visitor has seen. */
async function besideAnotherWallpaper(
  browser: Browser,
  picture: Buffer,
  run: (visitor: Page, kept: ShownWallpaper) => Promise<void>,
) {
  await withDisposableOwner(process.env, async (other) => {
    const [theirs, anonymous] = await Promise.all([
      browser.newContext(signedOut),
      browser.newContext(signedOut),
    ]);
    try {
      const page = await theirs.newPage();
      await signIn(page, other);
      const contributed = await uploadWallpaper(page, "shared.png", picture);
      const visitor = await anonymous.newPage();
      await run(visitor, await shownInGallery(visitor, other.id, contributed));
    } finally {
      await Promise.all([theirs.close(), anonymous.close()]);
    }
  });
}

test(
  "Account deletion removes the Profile and contributed Wallpaper from the Catalogue, and its receipt works signed out",
  journeyTests,
  async ({ page, browser }) => {
    test.setTimeout(360000);
    // Both Users contribute the same picture, so removing one must not touch the other.
    const picture = await plainPicture("#336699");
    await besideAnotherWallpaper(browser, picture, (visitor, kept) =>
      withDisposableOwner(process.env, async ({ id, email, password }) => {
        await page.goto("/web/sign-in");
        await page.getByTestId("sign-in-email-input").fill(email);
        await page.getByTestId("sign-in-password-input").fill(password);
        await page.getByTestId("sign-in-submit-button").click();
        await expect(page).not.toHaveURL(/\/sign-in(?:\?|$)/);
        const contributed = await uploadWallpaper(page, "shared.png", picture);
        const wallpaper = `/wallpaper/wallpapers/${contributed.wallpaperId}`;
        const erased = await shownInGallery(visitor, id, contributed);
        expect(await publicState(visitor, erased)).toEqual(available);
        expect(await publicState(visitor, kept)).toEqual(available);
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
          page.getByRole("textbox", {
            name: "Keep this link",
            exact: true,
          }),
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
        await expect
          .poll(
            async () => {
              // Outside the matcher, so one missing answer fails instead of being retried.
              expect(await publicState(visitor, kept)).toEqual(available);
              return publicState(visitor, erased);
            },
            { timeout: 60000, intervals: [1000] },
          )
          .toEqual(removed);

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

        await visitor.goto(gallery(id));
        await expect(
          visitor.getByText("No wallpapers match these filters."),
        ).toBeVisible();
        await expect(cardOf(visitor, erased)).toHaveCount(0);
        await shownInGallery(visitor, kept.profileId, kept);
        expect(await publicState(visitor, erased)).toEqual(removed);
        expect(await publicState(visitor, kept)).toEqual(available);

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
      }),
    );
  },
);
