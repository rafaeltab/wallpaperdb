import { fileURLToPath } from "node:url";

import { expect, test } from "@playwright/test";

import { journeyTests } from "./tags.ts";

const uploadFixture = fileURLToPath(
  new URL("../fixtures/fixture-a.png", import.meta.url),
);

test.use({ video: "on" });

test(
  "owner can upload a wallpaper through the queue",
  journeyTests,
  async ({ page }, testInfo) => {
    test.setTimeout(60000);
    const uuidErrors: string[] = [];
    page.on("pageerror", (error) => {
      if (error.message.includes("randomUUID")) uuidErrors.push(error.message);
    });
    page.on("console", (message) => {
      if (message.type() === "error" && message.text().includes("randomUUID"))
        uuidErrors.push(message.text());
    });
    // Establish the actual browser contract before mounting the upload screen.
    await page.goto("/web/");
    const context = await page.evaluate(() => ({
      origin: location.origin,
      secure: window.isSecureContext,
      randomUUID: typeof crypto.randomUUID,
      browser: navigator.userAgent,
    }));
    console.info("Upload UUID browser context", context);
    await testInfo.attach("browser-uuid-context", {
      body: JSON.stringify(context),
      contentType: "application/json",
    });
    if (testInfo.project.name === "chromium:http") {
      expect(context.origin).toContain("http://wallpaperdb-http.test:");
      expect(context.secure).toBe(false);
      expect(context.randomUUID).toBe("undefined");
    }
    await page.goto("/web/upload");

    await expect(page).not.toHaveURL(/\/sign-in(?:\?|$)/);
    await expect(page.getByTestId("upload-page")).toBeVisible();
    expect(uuidErrors).toEqual([]);

    const creating = page
      .waitForResponse(
        (response) =>
          response.url().endsWith("/wallpaper/wallpapers") &&
          response.request().method() === "POST" &&
          response.status() === 202,
      )
      .then(async (response) => {
        const receipt: unknown = await response.json();
        if (
          typeof receipt !== "object" ||
          receipt === null ||
          !("wallpaperId" in receipt) ||
          typeof receipt.wallpaperId !== "string"
        )
          throw new Error("Missing durable Wallpaper receipt");
        return receipt.wallpaperId;
      });
    // The 202 starts an asynchronous workflow. Observe this creation's actual
    // publication before checking UI completion, and register before selecting
    // the file so an immediate publication cannot race the observer.
    const publishing = page.waitForResponse(async (response) => {
      const path = new URL(response.url()).pathname;
      if (
        response.request().method() !== "GET" ||
        response.status() !== 200 ||
        !path.startsWith("/wallpaper/wallpapers/")
      )
        return false;
      if (
        path !== `/wallpaper/wallpapers/${encodeURIComponent(await creating)}`
      )
        return false;
      const status: unknown = await response.json();
      return (
        typeof status === "object" &&
        status !== null &&
        "state" in status &&
        status.state === "published"
      );
    });
    await Promise.all([
      creating,
      publishing,
      page.getByTestId("file-input").setInputFiles(uploadFixture),
    ]);

    await expect(page.getByTestId("upload-progress-status")).toHaveText(
      "Upload complete",
    );
    await expect(page.getByTestId("upload-progress-percent")).toHaveText(
      "100%",
    );
    await expect(page.getByTestId("upload-file-item")).toHaveCount(1);
    await expect(page.getByTestId("upload-failed-count")).toHaveCount(0);
    await expect(page.getByTestId("retry-failed-button")).toHaveCount(0);
    expect(uuidErrors).toEqual([]);
  },
);
