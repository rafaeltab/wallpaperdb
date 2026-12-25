import { readFile } from "node:fs/promises";

import {
  type Browser,
  type BrowserContext,
  expect,
  type Locator,
  type Page,
  test,
} from "@playwright/test";

import { withDisposableOwner } from "../src/disposable-owner.ts";
import { plainPicture, uploadWallpaper } from "./catalogue-wallpaper.ts";
import { waitForWallpaper } from "./journey-helpers.ts";
import { attachProfilePicture, signIn } from "./owner-asset.ts";
import {
  applyPicture,
  choosePicture,
  openPictureEditor,
  ownerProfile,
  settings,
  webp,
} from "./picture-editing.ts";
import { journeyTests } from "./tags.ts";

test.use({ actionTimeout: 15000, storageState: { cookies: [], origins: [] } });

const wide = { width: 1280, height: 800 };
const narrow = { width: 390, height: 844 };

const pqPicture = async () => ({
  name: "profile-pq.avif",
  mimeType: "image/avif",
  buffer: await readFile(
    new URL("../fixtures/profile-pq.avif", import.meta.url),
  ),
});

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

/** Waits until both Gateway and User project the qualified still HDR AVIF facts. */
async function waitForProjectedHdr(
  page: Page,
  profileId: string,
  assetId: string,
) {
  let gamut = "";
  await expect
    .poll(
      async () => {
        const response = await page.request.post("/gateway/graphql", {
          data: {
            query:
              "query($id:ID!){profile(id:$id){picture{id hdr{format motion gamut}}}}",
            variables: { id: profileId },
          },
        });
        const picture = (await response.json()).data?.profile?.picture;
        if (picture?.id !== assetId || !picture.hdr) return null;
        gamut = String(picture.hdr.gamut).toLowerCase();
        return `${picture.hdr.format}:${picture.hdr.motion}:${gamut}`;
      },
      { message: "Gateway projects qualified still HDR facts", timeout: 30000 },
    )
    .toMatch(/^AVIF:STATIC:(p3|rec2020)$/);

  await expect
    .poll(
      async () => {
        const profile = await ownerProfile(page);
        if (profile.pictureAssetId !== assetId || !profile.pictureHdr)
          return null;
        const hdr = profile.pictureHdr as {
          format?: string;
          motion?: string;
          gamut?: string;
        };
        return `${hdr.format}:${hdr.motion}:${hdr.gamut}`;
      },
      { message: "User projects qualified still HDR facts", timeout: 30000 },
    )
    .toBe(`avif:static:${gamut}`);

  return gamut;
}

async function openViewer(
  browser: Browser,
  owner: BrowserContext | undefined,
  options: {
    density: 1 | 2 | 3;
    dynamicRangeHigh: boolean;
    acceptStillHdrAvif: boolean;
  },
) {
  const context = await browser.newContext({
    storageState: owner
      ? await owner.storageState()
      : { cookies: [], origins: [] },
    deviceScaleFactor: options.density,
    viewport: wide,
  });
  await context.addInitScript(
    ({ dynamicRangeHigh, acceptStillHdrAvif }) => {
      if (dynamicRangeHigh) {
        const original = window.matchMedia.bind(window);
        window.matchMedia = (query: string) => {
          if (query !== "(dynamic-range: high)") return original(query);
          return {
            media: query,
            matches: true,
            onchange: null,
            addEventListener: () => {},
            removeEventListener: () => {},
            addListener: () => {},
            removeListener: () => {},
            dispatchEvent: () => false,
          } as MediaQueryList;
        };
      }
      if (acceptStillHdrAvif) {
        const ua = navigator.userAgent;
        const os = /Android/i.test(ua)
          ? "android"
          : /Macintosh|Mac OS X/i.test(ua)
            ? "macos"
            : /Windows/i.test(ua)
              ? "windows"
              : "linux";
        Reflect.set(globalThis, "__WALLPAPERDB_PICTURE_HDR_POLICY__", {
          accepted: [
            { browser: "chrome", os, format: "avif", motion: "static" },
          ],
        });
      }
    },
    {
      dynamicRangeHigh: options.dynamicRangeHigh,
      acceptStillHdrAvif: options.acceptStillHdrAvif,
    },
  );
  return { context, page: await context.newPage() };
}

async function expectSlotUrl(
  image: Locator,
  expectedUrl: string,
  pixels: number,
  view: string,
) {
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
              loaded: element.naturalWidth > 0 && element.naturalHeight > 0,
              box: Math.round(
                element.getBoundingClientRect().width * devicePixelRatio,
              ),
              visible: getComputedStyle(element).opacity === "1",
            };
          }),
        ),
      { message: view, timeout: 30000 },
    )
    .toEqual([
      {
        url: expectedUrl,
        loaded: true,
        box: pixels,
        visible: true,
      },
    ]);
}

async function expectHdrAvifResponse(
  page: Page,
  url: string,
  pixels: number,
  transfer: number,
) {
  const response = await page.request.get(url);
  expect(response.status()).toBe(200);
  expect(response.headers()["content-type"]).toBe("image/avif");
  const bytes = await response.body();
  expect(bytes.toString("latin1", 4, 12)).toBe("ftypavif");
  const sizeOffset = bytes.indexOf("ispe") + 8;
  expect([
    bytes.readUInt32BE(sizeOffset),
    bytes.readUInt32BE(sizeOffset + 4),
  ]).toEqual([pixels, pixels]);
  expect(bytes.readUInt16BE(bytes.indexOf("nclx") + 6)).toBe(transfer);
}

test(
  "An HDR AVIF picture shows as SDR by default, as HDR at exact sizes when accepted, and falls back to SDR on HDR failure",
  journeyTests,
  async ({ page, browser }) => {
    test.setTimeout(300000);
    await withDisposableOwner(process.env, async (owner) => {
      await signIn(page, owner);
      await page.goto(settings);
      const editor = await openPictureEditor(page);
      await choosePicture(editor, await pqPicture());
      await applyPicture(editor);
      await expect(editor).not.toBeVisible({ timeout: 30000 });

      const { pictureAssetId, handle } = await ownerProfile(page);
      const assetId = String(pictureAssetId);
      const profileHandle = String(handle);
      const gamut = await waitForProjectedHdr(page, owner.id, assetId);

      const { wallpaperId } = await uploadWallpaper(
        page,
        "hdr-owner-wallpaper.png",
        await plainPicture("#336699"),
      );
      await waitForWallpaper(page, wallpaperId);

      const sdrUrl = (pixels: number) =>
        `/asset/assets/${assetId}?w=${pixels}&h=${pixels}&format=webp&range=sdr&gamut=srgb`;
      const hdrUrl = (pixels: number) =>
        `/asset/assets/${assetId}?w=${pixels}&h=${pixels}&format=avif&motion=static&range=hdr&gamut=${gamut}`;

      // 1. Default policy: explicit SDR WebP even on an HDR display at 2x density.
      const sideRequests: string[] = [];
      const defaultViewer = await openViewer(browser, page.context(), {
        density: 2,
        dynamicRangeHigh: true,
        acceptStillHdrAvif: false,
      });
      defaultViewer.context.on("request", (request) => {
        const { pathname } = new URL(request.url());
        if (pathname.startsWith(`/asset/assets/${assetId}/`))
          sideRequests.push(pathname);
      });
      try {
        await defaultViewer.page.goto(`/web/profiles/@${profileHandle}`);
        await expectSlotUrl(
          slots.profile(defaultViewer.page),
          sdrUrl(208),
          208,
          "default policy profile 104px at 2x",
        );
        await expectSlotUrl(
          slots.menu(defaultViewer.page),
          sdrUrl(48),
          48,
          "default policy menu 24px at 2x",
        );
      } finally {
        await defaultViewer.context.close();
      }

      // 2. Test-accepted policy on an SDR display at 3x density: density never implies HDR.
      const sdrDisplayViewer = await openViewer(browser, undefined, {
        density: 3,
        dynamicRangeHigh: false,
        acceptStillHdrAvif: true,
      });
      try {
        await sdrDisplayViewer.page.goto(`/web/profiles/@${profileHandle}`);
        await expectSlotUrl(
          slots.profile(sdrDisplayViewer.page),
          sdrUrl(312),
          312,
          "SDR display at 3x stays explicit SDR",
        );
      } finally {
        await sdrDisplayViewer.context.close();
      }

      // 3. Test-accepted policy on an HDR display: HDR AVIF at exact sizes for every slot at 1x, 2x, 3x.
      const checkedHdrSizes = new Set<number>();
      for (const density of [1, 2, 3] as const) {
        for (const view of ["owner", "public"] as const) {
          const viewer = await openViewer(
            browser,
            view === "owner" ? page.context() : undefined,
            { density, dynamicRangeHigh: true, acceptStillHdrAvif: true },
          );
          viewer.context.on("request", (request) => {
            const { pathname } = new URL(request.url());
            if (pathname.startsWith(`/asset/assets/${assetId}/`))
              sideRequests.push(pathname);
          });
          const expectHdrSlot = async (image: Locator, width: number) => {
            const pixels = width * density;
            const url = hdrUrl(pixels);
            await expectSlotUrl(
              image,
              url,
              pixels,
              `HDR ${width}px slot in ${view} view at ${density}x`,
            );
            if (!checkedHdrSizes.has(pixels)) {
              checkedHdrSizes.add(pixels);
              await expectHdrAvifResponse(viewer.page, url, pixels, 16);
            }
          };
          try {
            // Visit slots from smallest to largest width so Chromium's srcset
            // MemoryCache never holds a larger candidate (e.g. 48px before 24px
            // menu, or 104px wide profile before 88px narrow profile) that Blink
            // may reuse in place of the smaller slot width.
            await viewer.page.goto(
              `/web/?profileId=${encodeURIComponent(owner.id)}`,
            );
            await expectHdrSlot(slots.filter(viewer.page), 40);
            if (view === "owner")
              await expectHdrSlot(slots.menu(viewer.page), 24);

            await viewer.page.goto(`/web/wallpapers/${wallpaperId}`);
            await expectHdrSlot(
              slots.contributor(viewer.page, profileHandle),
              48,
            );

            await viewer.page.setViewportSize(narrow);
            await viewer.page.goto(`/web/profiles/@${profileHandle}`);
            await expectHdrSlot(slots.profile(viewer.page), 88);

            await viewer.page.setViewportSize(wide);
            await viewer.page.goto(`/web/profiles/@${profileHandle}`);
            await expectHdrSlot(slots.profile(viewer.page), 104);
            if (view === "owner") {
              await viewer.page.goto("/web/settings/profile");
              await expectHdrSlot(slots.profile(viewer.page), 104);
            }
          } finally {
            await viewer.context.close();
          }
        }
      }
      expect(
        sideRequests,
        "displaying HDR pictures makes no metadata requests",
      ).toEqual([]);

      // 4. Failed HDR request falls back to explicit SDR WebP without breaking display.
      const fallbackViewer = await openViewer(browser, undefined, {
        density: 1,
        dynamicRangeHigh: true,
        acceptStillHdrAvif: true,
      });
      const failedHdrUrls: string[] = [];
      await fallbackViewer.page.route(
        new RegExp(`/asset/assets/${assetId}\\?.*range=hdr`),
        async (route) => {
          failedHdrUrls.push(route.request().url());
          await route.fulfill({
            status: 422,
            contentType: "application/problem+json",
            json: {
              type: "https://github.com/rafaeltab/wallpaperdb/blob/main/docs/problems/unsupported-rendition.md",
              title: "Unsupported Rendition",
              status: 422,
            },
          });
        },
      );
      try {
        await fallbackViewer.page.goto(`/web/profiles/@${profileHandle}`);
        await expectSlotUrl(
          slots.profile(fallbackViewer.page),
          sdrUrl(104),
          104,
          "failed HDR request falls back to explicit SDR WebP",
        );
        expect(failedHdrUrls.length).toBeGreaterThan(0);
      } finally {
        await fallbackViewer.context.close();
      }
    });
  },
);

test(
  "An SDR picture never requests HDR even when the display policy accepts HDR",
  journeyTests,
  async ({ page, browser }) => {
    test.setTimeout(180000);
    await withDisposableOwner(process.env, async (owner) => {
      const assetId = await attachProfilePicture(
        page,
        owner,
        await webp("blue"),
      );
      let handle = "";
      await expect
        .poll(
          async () => {
            const response = await page.request.post("/gateway/graphql", {
              data: {
                query:
                  "query($id:ID!){profile(id:$id){handle picture{id hdr{format}}}}",
                variables: { id: owner.id },
              },
            });
            const profile = (await response.json()).data?.profile;
            handle = String(profile?.handle ?? "");
            return (
              profile?.picture?.id === assetId && profile.picture.hdr === null
            );
          },
          { timeout: 30000 },
        )
        .toBe(true);

      const viewer = await openViewer(browser, page.context(), {
        density: 2,
        dynamicRangeHigh: true,
        acceptStillHdrAvif: true,
      });
      const hdrRequests: string[] = [];
      viewer.context.on("request", (request) => {
        if (request.url().includes("range=hdr"))
          hdrRequests.push(request.url());
      });
      try {
        await viewer.page.goto(`/web/profiles/@${handle}`);
        await expectSlotUrl(
          slots.profile(viewer.page),
          `/asset/assets/${assetId}?w=208&h=208&format=webp&range=sdr&gamut=srgb`,
          208,
          "SDR picture stays explicit SDR WebP under accepted HDR policy",
        );
        expect(hdrRequests).toEqual([]);
      } finally {
        await viewer.context.close();
      }
    });
  },
);
