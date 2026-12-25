import { expect, type Page, test } from "@playwright/test";
import sharp from "sharp";

import { withDisposableOwner } from "../src/disposable-owner.ts";
import { withAssetServiceStopped } from "./asset-service.ts";
import {
  expectCards,
  expectListed,
  plainPicture,
  uploadWallpaper,
} from "./catalogue-wallpaper.ts";
import { signIn } from "./owner-asset.ts";
import { journeyTests } from "./tags.ts";

test.use({
  actionTimeout: 15000,
  storageState: { cookies: [], origins: [] },
  video: "on",
});

const red = "#cc2222";
const blue = "#2244cc";

const photo = async () =>
  sharp(await plainPicture(red))
    .jpeg()
    .toBuffer();
/** A blue disc on nothing. */
const cutout = () =>
  sharp(
    Buffer.from(
      `<svg width="1280" height="720"><circle cx="640" cy="360" r="350" fill="${blue}"/></svg>`,
    ),
  )
    .png()
    .toBuffer();

/** How many of the owner's Wallpapers Gateway can rank by color among those delivered as AVIF. */
async function filterable(page: Page, profileId: string) {
  const response = await page.request.post("/gateway/graphql", {
    data: {
      query: `query($filter:WallpaperFilter,$sort:WallpaperSort) {
        searchWallpapers(filter:$filter,sort:$sort,first:20) { edges { node { wallpaperId } } }
      }`,
      variables: {
        filter: { profileId, rendition: { format: "AVIF" } },
        sort: { color: { targets: [{ color: red }] } },
      },
    },
  });
  const body = await response.json();
  expect(body.errors).toBeUndefined();
  return body.data.searchWallpapers.edges.length;
}

test(
  "filters by what can be delivered, combines with color, resets and survives a reload",
  journeyTests,
  async ({ page }) => {
    test.setTimeout(480000);
    await withDisposableOwner(process.env, async (owner) => {
      await signIn(page, owner);
      const upload = async (name: string, picture: Buffer) =>
        (await uploadWallpaper(page, name, picture)).wallpaperId;
      const opaque = await upload("photo.jpg", await photo());
      const transparent = await upload("cutout.png", await cutout());
      await expect
        .poll(() => filterable(page, owner.id), { timeout: 90000 })
        .toBe(2);

      const choices = (group: string) =>
        page.getByRole("group", { name: group, exact: true });
      const choice = (group: string, name: string) =>
        choices(group).getByRole("button", { name, exact: true });
      const selected = (group: string, name: string) =>
        expect(choice(group, name)).toHaveAttribute("aria-pressed", "true");
      const choose = async (group: string, name: string) => {
        await choice(group, name).click();
        await selected(group, name);
      };
      const openFilters = () =>
        page
          .getByRole("button", { name: "Toggle filters", exact: true })
          .click();
      const nothing = page.getByText("No wallpapers match these filters.");
      const capture = async (name: string) =>
        test.info().attach(name, {
          body: await page.screenshot(),
          contentType: "image/png",
        });

      const everything = [opaque, transparent].sort();
      await page.goto(`/web/?profileId=${owner.id}`);
      await expectCards(page, everything);
      await openFilters();

      // Neither was uploaded as an AVIF, and Asset can deliver both as one.
      await choose("Format", "AVIF");
      await expectCards(page, everything);
      await choose("Transparency", "Transparent");
      await expectCards(page, [transparent]);
      await capture("transparent-avif");

      // Asset admits only SDR stills as Wallpapers. An empty result keeps the selection.
      await choose("Motion", "Animated");
      await expect(nothing).toBeVisible();
      await selected("Format", "AVIF");
      await selected("Transparency", "Transparent");
      await expect(page).toHaveURL(/format=avif/);
      await expect(page).toHaveURL(/motion=animated/);
      await capture("nothing-matches");
      await choose("Motion", "Static");
      await expectCards(page, [transparent]);
      await choose("Dynamic range", "HDR");
      await expect(nothing).toBeVisible();
      await choose("Dynamic range", "SDR");
      await expectCards(page, [transparent]);

      // The best match for the color stays out while a filter excludes it.
      await page
        .getByRole("button", { name: "Add color or feature", exact: true })
        .click();
      await page.getByRole("textbox", { name: "Hex color" }).fill(red);
      await page.getByRole("button", { name: "Save", exact: true }).click();
      await expect(page).toHaveURL(/colors=/);
      await expectCards(page, [transparent]);
      await choose("Transparency", "Any");
      await expectCards(page, [opaque, transparent]);
      await choose("Transparency", "Transparent");
      await expectCards(page, [transparent]);

      const address = page.url();
      await page.reload();
      await expectCards(page, [transparent]);
      expect(page.url()).toBe(address);
      await openFilters();
      await selected("Format", "AVIF");
      await selected("Dynamic range", "SDR");
      await selected("Motion", "Static");
      await selected("Transparency", "Transparent");
      await capture("reloaded");

      await page.getByRole("button", { name: /^Remove #cc2222$/i }).click();
      await expect(page).not.toHaveURL(/colors=/);
      await expectCards(page, [transparent]);
      await choose("Transparency", "Any");
      await expectCards(page, everything);
      await choose("Motion", "Any");
      await selected("Format", "AVIF");
      await selected("Dynamic range", "SDR");
      await choose("Format", "Any");
      await selected("Dynamic range", "SDR");
      await choose("Dynamic range", "Any");
      await expectCards(page, everything);

      // A reload empties the browser's results, so these come from Gateway.
      await withAssetServiceStopped(async () => {
        await page.reload();
        await expectListed(page, everything);
        await openFilters();
        await choose("Format", "AVIF");
        await expectListed(page, everything);
        await choose("Transparency", "Transparent");
        await expectListed(page, [transparent]);
        await choose("Motion", "Animated");
        await expect(nothing).toBeVisible();
      });

      const clear = page.getByRole("button", {
        name: "Clear all filters",
        exact: true,
      });
      await clear.click();
      await expect(clear).toBeHidden();
      expect(new URL(page.url()).search).toBe("");
      for (const group of ["Format", "Dynamic range", "Motion", "Transparency"])
        await selected(group, "Any");
    });
  },
);
