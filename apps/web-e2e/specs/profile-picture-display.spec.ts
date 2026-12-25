import {
  type Browser,
  type BrowserContext,
  expect,
  type Locator,
  type Page,
  test,
} from "@playwright/test";
import { fileURLToPath } from "node:url";
import sharp from "sharp";

import { withDisposableOwner } from "../src/disposable-owner.ts";
import { plainPicture, uploadWallpaper } from "./catalogue-wallpaper.ts";
import { waitForWallpaper } from "./journey-helpers.ts";
import { attachProfilePicture } from "./owner-asset.ts";
import { journeyTests } from "./tags.ts";

test.use({ actionTimeout: 15000, storageState: { cookies: [], origins: [] } });

const wide = { width: 1280, height: 800 };
const narrow = { width: 390, height: 844 };

/** Waits until small Renditions of the Asset are served and the public Profile shows it. */
async function publicHandle(page: Page, profileId: string, assetId: string) {
  await expect
    .poll(
      async () =>
        (
          await page.request.get(
            `/asset/assets/${assetId}?w=24&h=24&format=webp&range=sdr&gamut=srgb`,
          )
        ).status(),
      { timeout: 30000 },
    )
    .toBe(200);
  let handle = "";
  await expect
    .poll(
      async () => {
        const response = await page.request.post("/gateway/graphql", {
          data: {
            query: "query($id:ID!){profile(id:$id){handle picture{id}}}",
            variables: { id: profileId },
          },
        });
        const profile = (await response.json()).data?.profile;
        handle = String(profile?.handle);
        return profile?.picture?.id;
      },
      {
        message: "the public Profile shows the attached Asset",
        timeout: 30000,
      },
    )
    .toBe(assetId);
  return handle;
}

const slots = {
  menu: (page: Page) => page.getByTestId("user-menu-trigger").locator("img"),
  filter: (page: Page) =>
    page
      .getByRole("button", { name: "Clear Profile filter", exact: true })
      .locator("..")
      .locator("img"),
  contributor: (page: Page, handle: string) =>
    page
      .getByRole("link", { name: new RegExp(`@${handle}`) })
      .locator("img")
      .first(),
  profile: (page: Page) =>
    page
      .getByRole("main")
      .last()
      .getByRole("img", { name: /'s profile picture$/ })
      .first()
      .locator("img"),
};

/** Waits for the slot to show this Asset at exactly `pixels` device pixels. */
async function expectShown(
  image: Locator,
  assetId: string,
  pixels: number,
  view: string,
) {
  const url = `/asset/assets/${assetId}?w=${pixels}&h=${pixels}&format=webp&range=sdr&gamut=srgb`;
  // The owner's own Profile can arrive late and replace the element, so read it in one step.
  await expect
    .poll(
      () =>
        image.evaluateAll((elements) =>
          elements.map((element) => {
            if (!(element instanceof HTMLImageElement))
              throw new Error("Expected a Profile picture image");
            const { pathname, search } = new URL(
              element.currentSrc || "about:blank",
            );
            return {
              url: pathname + search,
              box: Math.round(
                element.getBoundingClientRect().width * devicePixelRatio,
              ),
              visible: getComputedStyle(element).opacity === "1",
            };
          }),
        ),
      { message: view, timeout: 15000 },
    )
    .toEqual([{ url, box: pixels, visible: true }]);
  const decoded = await image.page().evaluate(async (src) => {
    const bitmap = await createImageBitmap(await (await fetch(src)).blob());
    return [bitmap.width, bitmap.height];
  }, url);
  expect(decoded, view).toEqual([pixels, pixels]);
}

async function openViewer(
  browser: Browser,
  owner: BrowserContext | undefined,
  density: number,
) {
  const context = await browser.newContext({
    storageState: owner
      ? await owner.storageState()
      : { cookies: [], origins: [] },
    deviceScaleFactor: density,
    viewport: wide,
  });
  return { context, page: await context.newPage() };
}

test(
  "A picture attached as an Asset loads at the exact size of every slot",
  journeyTests,
  async ({ page, browser }) => {
    test.setTimeout(240000);
    await withDisposableOwner(process.env, async (owner) => {
      const picture = await sharp({
        create: { width: 512, height: 512, channels: 3, background: "#ff8800" },
      })
        .webp()
        .toBuffer();
      const assetId = await attachProfilePicture(page, owner, picture);
      const { wallpaperId } = await uploadWallpaper(
        page,
        "wallpaper.png",
        await plainPicture("#336699"),
      );
      const handle = await publicHandle(page, owner.id, assetId);
      await waitForWallpaper(page, wallpaperId);

      const visit = async (
        view: "owner" | "public",
        density: 1 | 2 | 3,
        sideRequests: string[],
      ) => {
        const viewer = await openViewer(
          browser,
          view === "owner" ? page.context() : undefined,
          density,
        );
        viewer.context.on("request", (request) => {
          const { pathname } = new URL(request.url());
          if (pathname.startsWith(`/asset/assets/${assetId}/`))
            sideRequests.push(pathname);
        });
        const expectSlot = (image: Locator, width: number) =>
          expectShown(
            image,
            assetId,
            width * density,
            `${width}px slot in the ${view} view at ${density}x`,
          );
        try {
          await viewer.page.goto(`/web/wallpapers/${wallpaperId}`);
          await expectSlot(slots.contributor(viewer.page, handle), 48);

          await viewer.page.goto(
            `/web/?profileId=${encodeURIComponent(owner.id)}`,
          );
          await expectSlot(slots.filter(viewer.page), 40);
          if (view === "owner") await expectSlot(slots.menu(viewer.page), 24);

          await viewer.page.goto(`/web/profiles/@${handle}`);
          await expectSlot(slots.profile(viewer.page), 104);
          if (view === "owner") {
            await viewer.page.goto("/web/settings/profile");
            await expectSlot(slots.profile(viewer.page), 104);
          }

          await viewer.page.setViewportSize(narrow);
          await viewer.page.goto(`/web/profiles/@${handle}`);
          await expectSlot(slots.profile(viewer.page), 88);
        } finally {
          await viewer.context.close();
        }
      };

      const sideRequests: string[] = [];
      for (const density of [1, 2, 3] as const)
        await Promise.all([
          visit("owner", density, sideRequests),
          visit("public", density, sideRequests),
        ]);
      expect(sideRequests, "displaying a picture reads no metadata").toEqual(
        [],
      );
    });
  },
);

test(
  "An animated picture attached as an Asset keeps playing at the displayed size",
  journeyTests,
  async ({ page, browser }) => {
    test.setTimeout(120000);
    await withDisposableOwner(process.env, async (owner) => {
      // The left edge shows red, green, white and transparent in turn.
      const picture = await sharp(
        fileURLToPath(
          new URL("../fixtures/profile-disposal.gif", import.meta.url),
        ),
        { animated: true },
      )
        .resize(512, 512)
        .webp({ lossless: true, loop: 0, delay: [300, 300, 300, 300] })
        .toBuffer();
      const assetId = await attachProfilePicture(page, owner, picture);
      const handle = await publicHandle(page, owner.id, assetId);

      const viewer = await openViewer(browser, page.context(), 2);
      try {
        await viewer.page.goto(`/web/profiles/@${handle}`);
        for (const [image, width] of [
          [slots.menu(viewer.page), 24],
          [slots.profile(viewer.page), 104],
        ] as const) {
          await expectShown(image, assetId, width * 2, `${width}px slot at 2x`);
          const frames = new Set<string>();
          await expect
            .poll(
              async () => {
                const { data, info } = await sharp(
                  await image.screenshot({ animations: "allow" }),
                )
                  .removeAlpha()
                  .raw()
                  .toBuffer({ resolveWithObject: true });
                const offset =
                  (Math.floor(info.height / 2) * info.width +
                    Math.floor(info.width / 16)) *
                  info.channels;
                const [red, green, blue] = data.subarray(offset, offset + 3);
                if (red > 200 && green < 60 && blue < 60) frames.add("red");
                if (green > 200 && red < 60 && blue < 60) frames.add("green");
                return [...frames].sort();
              },
              {
                message: `the ${width}px picture displays distinct frames`,
                timeout: 15000,
                // Out of step with the 1200 ms loop, so samples reach every frame.
                intervals: [170],
              },
            )
            .toEqual(["green", "red"]);
        }
      } finally {
        await viewer.context.close();
      }
    });
  },
);
