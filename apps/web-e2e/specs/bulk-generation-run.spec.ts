import { expect, test } from "@playwright/test";
import sharp from "sharp";

import { withDisposableOwner } from "../src/disposable-owner.ts";
import { withAssetDatabase } from "./asset-database.ts";
import { attachProfilePicture } from "./owner-asset.ts";
import { journeyTests } from "./tags.ts";

test.use({ actionTimeout: 15000, storageState: { cookies: [], origins: [] } });

test(
  "an operator starts a bulk run on /admin, watches its progress and sees a failed file",
  journeyTests,
  async ({ page }) => {
    test.setTimeout(180000);
    await withDisposableOwner(process.env, async (owner) => {
      const picture = await sharp({
        create: { width: 512, height: 512, channels: 3, background: "#3366ff" },
      })
        .webp({ lossless: true })
        .toBuffer();
      const assetId = await attachProfilePicture(page, owner, picture);
      await withAssetDatabase(async (database) => {
        // Acceptance settles the Asset's targets first; the corruption must follow it.
        await expect
          .poll(() => database.generationSettled(assetId), { timeout: 60000 })
          .toBe(true);
        await database.corruptForGeneration(assetId);
      });

      await page.goto("/web/admin");
      await page.getByRole("radio", { name: "Asset IDs" }).check();
      await page.getByLabel(/Asset IDs \(at most 500\)/).fill(assetId);
      await page.getByTestId("admin-create-plan").click();
      await expect(page).toHaveURL(/\/web\/admin\/plans\/plan_[0-9a-f-]+$/);
      await expect(page.getByTestId("plan-readiness")).toHaveText("Ready", {
        timeout: 30000,
      });

      await page.getByTestId("plan-start").click();
      await expect(page).toHaveURL(/\/web\/admin\/runs\/run_[0-9a-f-]+$/);
      await expect(page.getByTestId("run-total-assets")).toHaveText("1");
      await expect(page.getByTestId("run-total-dispatched")).toHaveText("1", {
        timeout: 60000,
      });
      await expect(page.getByTestId("run-state")).toHaveText(
        "Completed with failures",
        { timeout: 90000 },
      );
      await expect(page.getByTestId("run-total-failed")).toHaveText("1");
      await expect(page.getByTestId("run-failures")).toContainText(assetId);
      await expect(page.getByTestId("run-failures")).toContainText(
        "processing failed",
      );
      await expect(
        page.getByRole("link", { name: "Plan the failed Assets again" }),
      ).toBeVisible();

      // Starting the plan again opens the same run instead of restarting the failed file.
      const runUrl = page.url();
      await page.getByRole("link", { name: /^plan_/ }).click();
      await page.getByTestId("plan-run-link").click();
      await expect(page).toHaveURL(runUrl);
    });
  },
);
