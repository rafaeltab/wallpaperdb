import { readFile } from "node:fs/promises";

import { expect, type Page, type Request, test } from "@playwright/test";
import { connect } from "nats";

import { withDisposableOwner } from "../src/disposable-owner.ts";
import {
  near,
  plainPicture,
  replaceFirstSource,
  shown,
  uploadWallpaper,
} from "./catalogue-wallpaper.ts";
import { signIn } from "./owner-asset.ts";
import { journeyTests } from "./tags.ts";

test.use({
  actionTimeout: 15000,
  storageState: { cookies: [], origins: [] },
  video: "on",
});

const red = [204, 34, 34];
const blue = [34, 68, 204];
const hex = (color: number[]) => `#${Buffer.from(color).toString("hex")}`;

/** The paths a new load of the grid requests by these IDs until it is quiet. */
async function loadGrid(page: Page, address: string, ids: string[]) {
  const requests: string[] = [];
  const observe = (request: Request) => {
    const url = new URL(request.url());
    const sent = url.href + (request.postData() ?? "");
    if (ids.some((id) => sent.includes(id))) requests.push(url.pathname);
  };
  page.on("request", observe);
  try {
    await page.goto(address, { waitUntil: "networkidle" });
  } finally {
    page.off("request", observe);
  }
  return requests;
}

test(
  "an uploaded Wallpaper appears in the grid, downloads, and follows its Source",
  journeyTests,
  async ({ page }) => {
    test.setTimeout(240000);
    await withDisposableOwner(process.env, async (owner) => {
      await signIn(page, owner);
      const picture = await plainPicture(hex(red));
      const wallpaper = await uploadWallpaper(page, "mountains.png", picture);
      const assetPath = `/asset/assets/${wallpaper.assetId}`;
      const ids = [wallpaper.wallpaperId, wallpaper.assetId];
      const grid = `/web/?profileId=${owner.id}`;
      const card = page.getByRole("button", {
        name: `Wallpaper ${wallpaper.wallpaperId}`,
        exact: true,
      });

      // Until Asset has inspected the upload, the grid shows the original.
      let first = { url: "" };
      await expect(async () => {
        const requests = await loadGrid(page, grid, ids);
        await expect(card).toBeVisible({ timeout: 1000 });
        const image = await shown(card);
        expect(image.path).toBe(assetPath);
        expect(image.selectors).toMatchObject({
          fit: "inside",
          format: "webp",
          range: "sdr",
        });
        expect(near(image.color, red)).toBe(true);
        expect(image.ratio).toBeCloseTo(16 / 9, 1);
        // The search result carries every fact, so only the image itself is requested.
        expect(new Set(requests)).toEqual(new Set([assetPath]));
        first = image;
      }).toPass({ timeout: 90000 });
      await test.info().attach("uploaded", {
        body: await page.screenshot(),
        contentType: "image/png",
      });

      await card.click();
      const downloading = page.waitForEvent("download");
      await page
        .getByRole("button", { name: "Download original", exact: true })
        .click();
      const download = await downloading;
      expect(download.suggestedFilename()).toBe(`${wallpaper.assetId}.png`);
      expect((await readFile(await download.path())).equals(picture)).toBe(
        true,
      );

      await replaceFirstSource(page, wallpaper, await plainPicture(hex(blue)));
      await expect(async () => {
        const revalidated = page.waitForRequest(first.url, { timeout: 10000 });
        await loadGrid(page, grid, ids);
        const { "if-none-match": validator } = await (
          await revalidated
        ).allHeaders();
        expect(validator).toMatch(/^"/);
        const image = await shown(card);
        expect(image.url).toBe(first.url);
        expect(near(image.color, blue)).toBe(true);
      }).toPass({ timeout: 90000 });
      await test.info().attach("replaced", {
        body: await page.screenshot(),
        contentType: "image/png",
      });

      const nats = await connect({
        servers: `localhost:${process.env.NATS_HOST_PORT ?? "4222"}`,
      });
      try {
        const manager = await nats.jetstreamManager();
        const streams = await manager.streams.list().next();
        expect(streams.length).toBeGreaterThan(0);
        const activeSubjects: string[] = [];
        const consumerNames: string[] = [];
        const consumerFilters: string[] = [];
        for (const stream of streams) {
          const info = await manager.streams.info(stream.config.name, {
            subjects_filter: ">",
          });
          activeSubjects.push(...Object.keys(info.state.subjects ?? {}));
          const consumers = await manager.consumers
            .list(stream.config.name)
            .next();
          for (const consumer of consumers) {
            consumerNames.push(consumer.name);
            if (consumer.config.filter_subject)
              consumerFilters.push(consumer.config.filter_subject);
            if (consumer.config.filter_subjects)
              consumerFilters.push(...consumer.config.filter_subjects);
          }
        }
        expect(
          activeSubjects.filter((subject) =>
            subject.startsWith("wallpaper.variant."),
          ),
        ).toEqual([]);
        expect(
          consumerFilters.filter((filter) =>
            filter.startsWith("wallpaper.variant."),
          ),
        ).toEqual([]);
        expect(
          consumerNames.filter(
            (name) =>
              name === "media-wallpaper-uploaded-consumer" ||
              /variant/i.test(name),
          ),
        ).toEqual([]);
        expect(activeSubjects).toContain("asset.capabilities");
        expect(activeSubjects).toContain("wallpaper.published");
      } finally {
        await nats.close();
      }
    });
  },
);
