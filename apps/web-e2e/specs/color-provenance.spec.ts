import { expect, type Page, test } from "@playwright/test";
import sharp from "sharp";

import { withDisposableOwner } from "../src/disposable-owner.ts";
import { withLegacyCatalogueEntries } from "./legacy-catalogue-entry.ts";
import { call, propose, signIn } from "./owner-asset.ts";
import { journeyTests } from "./tags.ts";

const red = "#cc2222";
const blue = "#2244cc";

test.use({
  actionTimeout: 15000,
  storageState: { cookies: [], origins: [] },
  video: "on",
});

const picture = (background: string) =>
  sharp({ create: { width: 1280, height: 720, channels: 3, background } })
    .png()
    .toBuffer();

/** Uploads through the web app and returns the published Wallpaper. */
async function upload(page: Page, name: string, buffer: Buffer) {
  await page.goto("/web/upload");
  const published = page.waitForResponse(async (response) => {
    if (
      !new URL(response.url()).pathname.startsWith("/wallpaper/wallpapers/") ||
      response.request().method() !== "GET" ||
      !response.ok()
    )
      return false;
    return (await response.json()).state === "published";
  });
  await page
    .getByTestId("file-input")
    .setInputFiles({ name, mimeType: "image/png", buffer });
  const { wallpaperId, assetId, sourceId } = await (await published).json();
  return {
    wallpaperId: String(wallpaperId),
    assetId: String(assetId),
    sourceId: String(sourceId),
  };
}

/** The owner's Wallpapers, best match for one color first. */
async function ranked(page: Page, profileId: string, color: string) {
  const response = await page.request.post("/gateway/graphql", {
    data: {
      query: `query($filter:WallpaperFilter,$sort:WallpaperSort) {
        searchWallpapers(filter:$filter,sort:$sort,first:20) { edges { node { wallpaperId } } }
      }`,
      variables: {
        filter: { profileId },
        sort: { color: { mode: "VIBE", targets: [{ color }] } },
      },
    },
  });
  const body = await response.json();
  expect(body.errors).toBeUndefined();
  return body.data.searchWallpapers.edges.map(
    (edge: { node: { wallpaperId: string } }) => edge.node.wallpaperId,
  );
}

/** Adds one search color in the web app and returns the resulting address. */
async function searchByColor(page: Page, profileId: string, color: string) {
  await page.goto(`/web/?profileId=${profileId}`);
  await page
    .getByRole("button", { name: "Toggle filters", exact: true })
    .click();
  await page
    .getByRole("button", { name: "Add color or feature", exact: true })
    .click();
  await page.getByRole("textbox", { name: "Hex color" }).fill(color);
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page).toHaveURL(/colors=/);
  return page.url();
}

async function expectCards(page: Page, wallpaperIds: readonly string[]) {
  const cards = page.getByRole("button", { name: /^Wallpaper / });
  await expect(cards).toHaveCount(wallpaperIds.length);
  for (const [position, id] of wallpaperIds.entries()) {
    const card = cards.nth(position);
    await expect(card).toHaveAccessibleName(`Wallpaper ${id}`);
    // The card fades its picture in once it has loaded.
    await expect(card.locator("img")).toHaveCSS("opacity", "1", {
      timeout: 30000,
    });
  }
}

async function deliveredColor(page: Page, assetId: string) {
  const response = await page.request.get(
    `/asset/assets/${assetId}?w=256&format=png`,
  );
  if (!response.ok()) return undefined;
  const { dominant } = await sharp(await response.body()).stats();
  return dominant.r > dominant.b ? red : blue;
}

test(
  "color search keeps a Wallpaper's first colors after its Source is replaced",
  journeyTests,
  async ({ page }) => {
    test.setTimeout(240000);
    await withDisposableOwner(process.env, (owner) =>
      withLegacyCatalogueEntries(page, async (catalogue) => {
        await signIn(page, owner);
        const first = await upload(page, "red.png", await picture(red));
        const control = await upload(page, "blue.png", await picture(blue));
        for (const wallpaper of [first, control])
          await catalogue.show({ ...wallpaper, ownerId: owner.id });
        const byRed = [first.wallpaperId, control.wallpaperId];
        const byBlue = [control.wallpaperId, first.wallpaperId];
        await expect
          .poll(() => ranked(page, owner.id, red), { timeout: 60000 })
          .toEqual(byRed);
        expect(await ranked(page, owner.id, blue)).toEqual(byBlue);
        const blueSearch = await searchByColor(page, owner.id, blue);
        await expectCards(page, byBlue);
        const redSearch = await searchByColor(page, owner.id, red);
        await expectCards(page, byRed);
        await test.info().attach("before-replacement", {
          body: await page.screenshot(),
          contentType: "image/png",
        });

        const analyzed = await catalogue.analysisInputs();
        const replacement = await propose(
          page,
          first.assetId,
          { replaces: first.sourceId },
          "1",
          await picture(blue),
        );
        const accepted = await call(
          page,
          `/asset/assets/${first.assetId}/source-candidates/${replacement.candidateId}/accept`,
          { method: "POST", json: replacement.intent },
        );
        expect(accepted.body).toMatchObject({ status: "accepted" });
        // Waiting for the replacement to be public proves that the change itself took effect.
        await expect
          .poll(() => deliveredColor(page, first.assetId), { timeout: 60000 })
          .toBe(blue);

        await page.goto(redSearch);
        await expectCards(page, byRed);
        await test.info().attach("after-replacement", {
          body: await page.screenshot(),
          contentType: "image/png",
        });
        await page.goto(blueSearch);
        await expectCards(page, byBlue);
        expect(await ranked(page, owner.id, red)).toEqual(byRed);
        expect(await ranked(page, owner.id, blue)).toEqual(byBlue);
        expect(await catalogue.analysisInputs()).toBe(analyzed);
      }),
    );
  },
);
