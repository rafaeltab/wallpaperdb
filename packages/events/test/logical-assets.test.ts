import { describe, expect, it } from "vitest";
import { ProfileUpdatedEventSchema } from "../src/index.js";
import { contractDetailTests } from "./helpers/tags.js";

describe("logical asset contracts", contractDetailTests, () => {
  it("announces a picture using an Asset ID and no legacy storage payload", () => {
    const time = "2026-01-01T00:00:00.000Z";
    expect(
      ProfileUpdatedEventSchema.safeParse({
        eventId: "picture-event",
        eventType: "profile.updated",
        timestamp: time,
        profile: {
          id: "profile-1",
          displayName: "Test",
          handle: "test",
          claimGeneration: 1,
          biographyMarkdown: "",
          pictureAssetId: "asset_1",
          version: 2,
          createdAt: time,
          updatedAt: time,
        },
        change: {
          type: "picture-changed",
          before: null,
          after: "asset_1",
          source: "upload",
          asset: null,
        },
      }).success
    ).toBe(true);
  });
});
