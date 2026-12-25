import { expect, type Locator, type Page } from "@playwright/test";
import sharp from "sharp";

import { call, propose } from "./owner-asset.ts";

export interface PublishedWallpaper {
  readonly wallpaperId: string;
  readonly assetId: string;
  readonly sourceId: string;
}

export const plainPicture = (
  background: string,
  size = { width: 1280, height: 720 },
) =>
  sharp({ create: { ...size, channels: 3, background } })
    .png()
    .toBuffer();

/** A JPEG whose color profile has a red that matches no known gamut. */
export async function pictureWithUnknownColors(background: string) {
  const picture = await sharp(await plainPicture(background))
    .withIccProfile("p3")
    .jpeg()
    .toBuffer();
  const profile = picture.indexOf("acsp") - 36;
  const red = profile + picture.readUInt32BE(picture.indexOf("rXYZ") + 4);
  picture.writeInt32BE(0.6 * 65536, red + 8);
  return picture;
}

/** Uploads through the web app and returns the published Wallpaper. */
export async function uploadWallpaper(
  page: Page,
  name: string,
  buffer: Buffer,
): Promise<PublishedWallpaper> {
  await page.goto("/web/upload");
  const published = page.waitForResponse(
    async (response) => {
      if (
        !new URL(response.url()).pathname.startsWith(
          "/wallpaper/wallpapers/",
        ) ||
        response.request().method() !== "GET" ||
        !response.ok()
      )
        return false;
      return (await response.json()).state === "published";
    },
    { timeout: 60000 },
  );
  await page.getByTestId("file-input").setInputFiles({
    name,
    mimeType: name.endsWith(".png") ? "image/png" : "image/jpeg",
    buffer,
  });
  const { wallpaperId, assetId, sourceId } = await (await published).json();
  return {
    wallpaperId: String(wallpaperId),
    assetId: String(assetId),
    sourceId: String(sourceId),
  };
}

/** How many of the owner's Wallpapers Gateway can rank by color among those delivered as AVIF. */
export async function filterable(page: Page, profileId: string) {
  const response = await page.request.post("/gateway/graphql", {
    data: {
      query: `query($filter:WallpaperFilter,$sort:WallpaperSort) {
        searchWallpapers(filter:$filter,sort:$sort,first:20) { edges { node { wallpaperId } } }
      }`,
      variables: {
        filter: { profileId, rendition: { format: "AVIF" } },
        sort: { color: { targets: [{ color: "#cc2222" }] } },
      },
    },
  });
  const body = await response.json();
  expect(body.errors).toBeUndefined();
  return body.data.searchWallpapers.edges.length;
}

/** Replaces the first Source as its owner. */
export async function replaceFirstSource(
  page: Page,
  { assetId, sourceId }: PublishedWallpaper,
  picture: Buffer,
) {
  const { candidateId, intent } = await propose(
    page,
    assetId,
    { replaces: sourceId },
    "1",
    picture,
  );
  const accepted = await call(
    page,
    `/asset/assets/${assetId}/source-candidates/${candidateId}/accept`,
    { method: "POST", json: intent },
  );
  expect(accepted.body).toMatchObject({ status: "accepted" });
}

/** The grid shows exactly these Wallpapers, in this order. */
export async function expectListed(
  page: Page,
  wallpaperIds: readonly string[],
) {
  const cards = page.getByRole("button", { name: /^Wallpaper / });
  await expect(cards).toHaveCount(wallpaperIds.length);
  for (const [position, id] of wallpaperIds.entries())
    await expect(cards.nth(position)).toHaveAccessibleName(`Wallpaper ${id}`);
}

/** The grid shows exactly these Wallpapers, in this order, with their pictures. */
export async function expectCards(page: Page, wallpaperIds: readonly string[]) {
  await expectListed(page, wallpaperIds);
  const cards = page.getByRole("button", { name: /^Wallpaper / });
  // The card fades its picture in once it has loaded.
  for (const position of wallpaperIds.keys())
    await expect(cards.nth(position).locator("img")).toHaveCSS("opacity", "1", {
      timeout: 30000,
    });
}

/** What the card shows once its picture has loaded. */
export async function shown(card: Locator) {
  await expect(card.locator("img")).toHaveCSS("opacity", "1", {
    timeout: 5000,
  });
  return card.locator("img").evaluate((image: HTMLImageElement) => {
    const canvas = document.createElement("canvas");
    canvas.width = image.naturalWidth;
    canvas.height = image.naturalHeight;
    const context = canvas.getContext("2d");
    if (!context) throw new Error("Missing canvas");
    context.drawImage(image, 0, 0);
    const url = new URL(image.currentSrc);
    const [r, g, b] = context.getImageData(
      canvas.width / 2,
      canvas.height / 2,
      1,
      1,
    ).data;
    return {
      path: url.pathname,
      selectors: Object.fromEntries(url.searchParams),
      url: url.href,
      color: [r, g, b],
      ratio: image.clientWidth / image.clientHeight,
    };
  });
}

/** Allows for what a lossy Rendition does to a flat color. */
export const near = (color: number[], expected: number[]) =>
  color.every((value, channel) => Math.abs(value - expected[channel]) <= 6);
