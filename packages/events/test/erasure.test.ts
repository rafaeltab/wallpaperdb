import { describe, expect, it } from "vitest";
import {
  ContributorErasedSchema,
  EraseContributorSchema,
  EraseOwnerSchema,
  OwnerErasedSchema,
  ProfileDeletedEventSchema,
  WallpaperDeletedSchema,
} from "../src/schemas/index.js";
import { contractDetailTests } from "./helpers/tags.js";

describe("erasure contracts", contractDetailTests, () => {
  const deletedProfile = {
    eventId: "evt_1",
    eventType: "profile.deleted",
    timestamp: "2026-10-01T00:00:00.000Z",
    profile: { id: "user_1", version: 4 },
  };

  it("announces a deleted Profile by identity and version only", () => {
    expect(ProfileDeletedEventSchema.parse(deletedProfile)).toEqual(deletedProfile);
    for (const profile of [
      { id: "user_1" },
      { id: "user_1", version: 0 },
      { id: "user_1", version: 4, handle: "ada" },
    ])
      expect(ProfileDeletedEventSchema.safeParse({ ...deletedProfile, profile }).success).toBe(
        false
      );
  });

  it("announces a deleted Wallpaper without its contributor", () => {
    const deleted = { wallpaperId: "wp_1", assetId: "asset_1", version: 2 };
    expect(WallpaperDeletedSchema.parse(deleted)).toEqual(deleted);
    expect(WallpaperDeletedSchema.safeParse({ wallpaperId: "wp_1", version: 2 }).success).toBe(
      false
    );
    expect(WallpaperDeletedSchema.safeParse({ ...deleted, contributorId: "user_1" }).success).toBe(
      false
    );
  });

  it("names the erased person in commands and never in their confirmations", () => {
    const eraseOwner = { commandId: "c1", applicationReference: "e1", ownerSubject: "user_1" };
    expect(EraseOwnerSchema.parse(eraseOwner)).toEqual(eraseOwner);
    expect(EraseOwnerSchema.safeParse({ ...eraseOwner, ownerNamespace: "other" }).success).toBe(
      false
    );
    const ownerErased = { commandId: "c1", applicationReference: "e1", deletedAssets: 0 };
    expect(OwnerErasedSchema.parse(ownerErased)).toEqual(ownerErased);
    expect(OwnerErasedSchema.safeParse({ ...ownerErased, ownerSubject: "user_1" }).success).toBe(
      false
    );

    const eraseContributor = { commandId: "c2", contributorId: "user_1" };
    expect(EraseContributorSchema.parse(eraseContributor)).toEqual(eraseContributor);
    const contributorErased = { commandId: "c2", deletedWallpapers: 3 };
    expect(ContributorErasedSchema.parse(contributorErased)).toEqual(contributorErased);
    expect(
      ContributorErasedSchema.safeParse({ ...contributorErased, contributorId: "user_1" }).success
    ).toBe(false);
  });
});
