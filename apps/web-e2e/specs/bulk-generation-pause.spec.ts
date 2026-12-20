import { expect, type Page, test } from "@playwright/test";
import sharp from "sharp";

import { withDisposableOwner } from "../src/disposable-owner.ts";
import { withAssetDatabase } from "./asset-database.ts";
import { activateConfiguration, restartAssetService } from "./asset-service.ts";
import { attachProfilePicture } from "./owner-asset.ts";
import { journeyTests } from "./tags.ts";

test.use({ actionTimeout: 15000, storageState: { cookies: [], origins: [] } });

const picture = () =>
  sharp({
    create: { width: 512, height: 512, channels: 3, background: "#33aa66" },
  })
    .webp({ lossless: true })
    .toBuffer();

/** Plans and starts the Asset on /admin, and leaves the page on its run. */
async function startRun(page: Page, assetId: string) {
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
  await expect(page.getByTestId("run-total-dispatched")).toHaveText("1", {
    timeout: 60000,
  });
  return page.url();
}

test(
  "an operator pauses a bulk run after its running file drains, restarts the service and resumes it",
  journeyTests,
  async ({ page }) => {
    test.setTimeout(300000);
    await withDisposableOwner(process.env, async (owner) => {
      const assetId = await attachProfilePicture(page, owner, await picture());
      await withAssetDatabase(async (database) => {
        await expect
          .poll(() => database.generationSettled(assetId), { timeout: 60000 })
          .toBe(true);
        // The file keeps running, as on a busy replica, until the journey releases it.
        await database.holdGeneration(assetId);
        try {
          await startRun(page, assetId);
          await expect(page.getByTestId("run-state")).toHaveText("Running");

          await page.getByTestId("run-pause").click();
          await expect(page.getByTestId("run-state")).toHaveText("Pausing");
          await expect(page.getByTestId("run-running")).toContainText(assetId);
          await database.releaseGeneration(assetId);
          await expect(page.getByTestId("run-state")).toHaveText("Paused", {
            timeout: 90000,
          });
          await expect(page.getByTestId("run-total-running")).toHaveText("0");
          await expect(page.getByTestId("run-total-completed")).toHaveText("1");
        } finally {
          await database.releaseGeneration(assetId);
        }
        const generations = await database.generations(assetId);

        await restartAssetService();
        await page.reload();
        await expect(page.getByTestId("run-state")).toHaveText("Paused", {
          timeout: 30000,
        });
        await page.getByTestId("run-resume").click();
        await expect(page.getByTestId("run-state")).toHaveText("Completed", {
          timeout: 90000,
        });
        // Resuming generated nothing again.
        expect(await database.generations(assetId)).toBe(generations);
      });
    });
  },
);

test(
  "an operator sees a bulk run need a replan after a configuration change, and starts a new plan",
  journeyTests,
  async ({ page }) => {
    test.setTimeout(300000);
    await withDisposableOwner(process.env, async (owner) => {
      const assetId = await attachProfilePicture(page, owner, await picture());
      await withAssetDatabase(async (database) => {
        await expect
          .poll(() => database.generationSettled(assetId), { timeout: 60000 })
          .toBe(true);
        await database.holdGeneration(assetId);
        try {
          const replaced = await startRun(page, assetId);
          await activateConfiguration("replacement");
          try {
            await expect(page.getByTestId("run-state")).toHaveText(
              "Needs replan",
              { timeout: 30000 },
            );
          } finally {
            await activateConfiguration("original");
          }
          // The run stays replaced even though its configuration is active again.
          await page.reload();
          await expect(page.getByTestId("run-state")).toHaveText(
            "Needs replan",
          );
          await expect(page.getByTestId("run-replan")).toContainText(
            "never resumes",
          );
          await expect(page.getByTestId("run-resume")).toHaveCount(0);
          await expect(page.getByTestId("run-pause")).toHaveCount(0);

          await page
            .getByRole("link", { name: "Plan these Assets again" })
            .click();
          await expect(page).toHaveURL(/\/web\/admin$/);
          const replacement = await startRun(page, assetId);
          expect(replacement).not.toBe(replaced);
          await expect(page.getByTestId("run-state")).toHaveText("Running");
        } finally {
          await database.releaseGeneration(assetId);
        }
      });
    });
  },
);
