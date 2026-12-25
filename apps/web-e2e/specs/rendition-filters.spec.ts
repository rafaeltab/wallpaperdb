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
const animation = () =>
  sharp("fixtures/profile-disposal.gif", { animated: true })
    .resize(1280, 720, { fit: "fill", kernel: "nearest" })
    .flatten({ background: "#22aa44" })
    .webp()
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
      const upload = async (name: string, picture: Buffer, type: string) =>
        (await uploadWallpaper(page, name, picture, type)).wallpaperId;
      const opaque = await upload("photo.jpg", await photo(), "image/jpeg");
      const transparent = await upload(
        "cutout.png",
        await cutout(),
        "image/png",
      );
      const animated = await upload(
        "loop.webp",
        await animation(),
        "image/webp",
      );
      await expect
        .poll(() => filterable(page, owner.id), { timeout: 90000 })
        .toBe(3);

      const choices = (group: string) =>
        page.getByRole("group", { name: group, exact: true });
      const choice = (group: string, name: string) =>
        choices(group).getByRole("button", { name, exact: true });
      const choose = async (group: string, name: string) => {
        await choice(group, name).click();
        await expect(choice(group, name)).toHaveAttribute(
          "aria-pressed",
          "true",
        );
      };
      const openFilters = () =>
        page
          .getByRole("button", { name: "Toggle filters", exact: true })
          .click();
      const cards = page.getByRole("button", { name: /^Wallpaper / });
      const nothing = page.getByText("No wallpapers match these filters.");
      const capture = async (name: string) =>
        test.info().attach(name, {
          body: await page.screenshot(),
          contentType: "image/png",
        });

      const everything = [opaque, transparent, animated].sort();
      await page.goto(`/web/?profileId=${owner.id}`);
      await expectCards(page, everything);
      await openFilters();

      // None was uploaded as an AVIF, and Asset can deliver each as one.
      await choose("Format", "AVIF");
      await expectCards(page, everything);
      await choose("Transparency", "Transparent");
      await expectCards(page, [transparent]);
      await capture("transparent-avif");
      await choose("Transparency", "Any");
      await expectCards(page, everything);

      // The animation becomes a still AVIF or a moving GIF, never a moving AVIF.
      await choose("Motion", "Animated");
      await expect(nothing).toBeVisible();
      await expect(choice("Format", "AVIF")).toHaveAttribute(
        "aria-pressed",
        "true",
      );
      await expect(page).toHaveURL(/format=avif/);
      await expect(page).toHaveURL(/motion=animated/);
      await capture("nothing-matches");
      await choose("Format", "GIF");
      await expectCards(page, [animated]);
      await choose("Motion", "Any");
      await choose("Dynamic range", "HDR");
      await expect(nothing).toBeVisible();
      await choose("Dynamic range", "SDR");
      await expectCards(page, everything);

      await page
        .getByRole("button", { name: "Add color or feature", exact: true })
        .click();
      await page.getByRole("textbox", { name: "Hex color" }).fill(blue);
      await page.getByRole("button", { name: "Save", exact: true }).click();
      await expect(page).toHaveURL(/colors=/);
      await expect(cards).toHaveCount(3);
      await expect(cards.first()).toHaveAccessibleName(
        `Wallpaper ${transparent}`,
      );
      // The best match for the color stays out while a filter excludes it.
      await choose("Motion", "Animated");
      await expectCards(page, [animated]);

      const address = page.url();
      await page.reload();
      await expectCards(page, [animated]);
      expect(page.url()).toBe(address);
      await openFilters();
      for (const [group, name] of [
        ["Format", "GIF"],
        ["Dynamic range", "SDR"],
        ["Motion", "Animated"],
        ["Transparency", "Any"],
      ])
        await expect(choice(group, name)).toHaveAttribute(
          "aria-pressed",
          "true",
        );
      await capture("reloaded");

      await page.getByRole("button", { name: /^Remove #2244cc$/i }).click();
      await expect(page).not.toHaveURL(/colors=/);
      await expectCards(page, [animated]);
      await choose("Motion", "Any");
      await expectCards(page, everything);
      const selected = (group: string, name: string) =>
        expect(choice(group, name)).toHaveAttribute("aria-pressed", "true");
      await selected("Format", "GIF");
      await selected("Dynamic range", "SDR");
      await choose("Format", "Any");
      await selected("Dynamic range", "SDR");
      await choose("Format", "PNG");
      await choose("Dynamic range", "Any");
      await selected("Format", "PNG");

      // A reload empties the browser's results, so these come from Gateway.
      await withAssetServiceStopped(async () => {
        await page.reload();
        await expectListed(page, everything);
        await openFilters();
        await choose("Transparency", "Transparent");
        await expectListed(page, [transparent]);
        await choose("Format", "GIF");
        await choose("Transparency", "Any");
        await choose("Motion", "Animated");
        await expectListed(page, [animated]);
      });

      const clear = page.getByRole("button", {
        name: "Clear all filters",
        exact: true,
      });
      await clear.click();
      await expect(clear).toBeHidden();
      expect(new URL(page.url()).search).toBe("");
      for (const group of ["Format", "Dynamic range", "Motion", "Transparency"])
        await expect(choice(group, "Any")).toHaveAttribute(
          "aria-pressed",
          "true",
        );
    });
  },
);
