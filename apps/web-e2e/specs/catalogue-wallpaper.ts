import { crc32 } from "node:zlib";

import { expect, type Page } from "@playwright/test";
import sharp from "sharp";

import { call, propose } from "./owner-asset.ts";

export interface PublishedWallpaper {
  readonly wallpaperId: string;
  readonly assetId: string;
  readonly sourceId: string;
}

export const plainPicture = (background: string) =>
  sharp({ create: { width: 1280, height: 720, channels: 3, background } })
    .png()
    .toBuffer();

/** A PNG that names no color space, so Asset can only deliver it unchanged. */
export async function pictureWithUnknownColors(background: string) {
  const picture = await plainPicture(background);
  const chunk = Buffer.concat([
    Buffer.from("cICP"),
    Buffer.from([2, 13, 0, 1]),
  ]);
  const framed = Buffer.alloc(chunk.length + 8);
  framed.writeUInt32BE(4, 0);
  chunk.copy(framed, 4);
  framed.writeUInt32BE(crc32(chunk), chunk.length + 4);
  const afterHeader = 33;
  return Buffer.concat([
    picture.subarray(0, afterHeader),
    framed,
    picture.subarray(afterHeader),
  ]);
}

/** Uploads through the web app and returns the published Wallpaper. */
export async function uploadWallpaper(
  page: Page,
  name: string,
  buffer: Buffer,
): Promise<PublishedWallpaper> {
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
