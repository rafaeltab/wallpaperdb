import { expect, test } from "@playwright/test";

import { withDisposableOwner } from "../src/disposable-owner.ts";
import { signIn } from "./owner-asset.ts";
import {
  applyPicture,
  choosePicture,
  expectGeneratedAvatar,
  expectShown,
  openPictureEditor,
  ownerProfile,
  pngFile,
  removePicture,
  savedColor,
} from "./picture-editing.ts";
import { journeyTests } from "./tags.ts";

test.use({ actionTimeout: 15000, storageState: { cookies: [], origins: [] } });

test(
  "A new user's Clerk picture becomes a Profile picture they can replace and remove",
  journeyTests,
  async ({ page }) => {
    test.setTimeout(180000);
    await withDisposableOwner(process.env, async (owner) => {
      await owner.setPicture((await pngFile("red")).buffer);
      await signIn(page, owner);
      await page.goto("/web/settings/profile");
      await expect
        .poll(async () => (await ownerProfile(page)).pictureAssetId, {
          timeout: 60000,
        })
        .not.toBeNull();
      const { pictureAssetId } = await ownerProfile(page);
      expect(await savedColor(page, pictureAssetId)).toBe("red");
      await page.reload();
      await expectShown(page, pictureAssetId, "red");

      const editor = await openPictureEditor(page);
      await choosePicture(editor, await pngFile("blue"));
      await applyPicture(editor);
      await expect(editor).not.toBeVisible({ timeout: 60000 });
      await expectShown(page, pictureAssetId, "blue");

      await removePicture(page);
      await expectGeneratedAvatar(page);
      expect((await ownerProfile(page)).pictureAssetId).toBeNull();
    });
  },
);
