import { expect, test } from "@playwright/test";

import { withDisposableOwner } from "../src/disposable-owner.ts";
import { withAssetServiceStopped } from "./asset-service.ts";
import { attachProfilePicture, call, signIn } from "./owner-asset.ts";
import {
  acceptance,
  expectGeneratedAvatar,
  expectShown,
  hold,
  isPost,
  openPictureEditor,
  ownerProfile,
  removePicture,
  save,
  savedNotice,
  settings,
  webp,
} from "./picture-editing.ts";
import { journeyTests } from "./tags.ts";

test.use({ actionTimeout: 15000, storageState: { cookies: [], origins: [] } });

test(
  "A picture removed while Asset is down is deleted once Asset is back, and a later one gets a new Asset",
  journeyTests,
  async ({ page, browser }) => {
    test.setTimeout(300000);
    await withDisposableOwner(process.env, async (owner) => {
      const removedId = await attachProfilePicture(
        page,
        owner,
        await webp("red"),
      );
      const removedStatus = async () =>
        (await page.request.get(`/asset/assets/${removedId}`)).status();
      await page.goto(settings);
      await expectShown(page, removedId, "red");
      expect(await removedStatus()).toBe(200);

      await withAssetServiceStopped(async () => {
        expect(await removedStatus()).toBeGreaterThanOrEqual(500);
        await removePicture(page);
        await expect(page.getByText("Generated avatar selected")).toBeVisible();
        await expectGeneratedAvatar(page);
        await page.reload();
        await expectGeneratedAvatar(page);
      });

      await expect.poll(removedStatus, { timeout: 60000 }).toBe(404);
      const { handle, pictureAssetId } = await ownerProfile(page);
      expect(pictureAssetId).toBeNull();
      const visitor = await browser.newContext({
        storageState: { cookies: [], origins: [] },
      });
      try {
        const publicPage = await visitor.newPage();
        await expect(async () => {
          await publicPage.goto(`/web/profiles/@${String(handle)}`);
          await expectGeneratedAvatar(publicPage);
        }).toPass({ timeout: 30000 });
      } finally {
        await visitor.close();
      }

      await page.reload();
      const editor = await openPictureEditor(page);
      await save(editor, "blue");
      // Asset has just started, so attaching can take longer than the default 5 s.
      await expect(editor).not.toBeVisible({ timeout: 30000 });
      const later = await ownerProfile(page);
      expect(later.pictureAssetId).toMatch(/^asset_/);
      expect(later.pictureAssetId).not.toBe(removedId);
      await expectShown(page, later.pictureAssetId, "blue");
      expect(await removedStatus()).toBe(404);
    });
  },
);

test(
  "Removing while a first picture is being attached leaves the Profile without a picture",
  journeyTests,
  async ({ page }) => {
    test.setTimeout(120000);
    await withDisposableOwner(process.env, async (owner) => {
      await signIn(page, owner);
      await page.goto(settings);
      const started = page.waitForResponse(
        (response) =>
          response.url().endsWith("/picture-attachments") &&
          response.request().method() === "POST",
      );
      const editor = await openPictureEditor(page);
      const pending = await hold(page, acceptance, isPost);
      await save(editor, "red");
      const { attachmentId } = await (await started).json();
      await pending.held;

      // Settings offer no removal without a picture, so this stands in for another session.
      const { version } = await ownerProfile(page);
      const removal = await call(page, "/user/profile/me/picture", {
        method: "DELETE",
        json: { expectedVersion: version },
      });
      expect(removal.status).toBe(200);
      pending.release();

      await expect(editor.getByRole("alert")).toContainText(
        "Your Profile changed elsewhere. Review the latest saved picture",
      );
      await expect(savedNotice(page)).toHaveCount(0);
      await expect
        .poll(
          async () =>
            (
              await call(
                page,
                `/user/profile/me/picture-attachments/${String(attachmentId)}`,
              )
            ).body,
          { timeout: 30000 },
        )
        .toMatchObject({ state: "conflicted", deletion: "complete" });
      expect((await ownerProfile(page)).pictureAssetId).toBeNull();
      await page.reload();
      await expectGeneratedAvatar(page);
    });
  },
);
