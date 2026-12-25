import { describe, expect, it } from "vitest";
import { ProfileUpdatedEventSchema } from "../src/index.js";
import { contractDetailTests } from "./helpers/tags.js";

describe("logical asset contracts", contractDetailTests, () => {
  it("announces a picture using a logical reference without storage coordinates", () => {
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
          pictureAssetId: "picture-1",
          version: 2,
          createdAt: time,
          updatedAt: time,
        },
        change: {
          type: "picture-changed",
          before: null,
          after: "picture-1",
          source: "upload",
          asset: {
            id: "picture-1",
            reference: { owner: "user", id: "picture-1" },
            mimeType: "image/webp",
            width: 1600,
            height: 900,
            fileSizeBytes: 100,
          },
        },
      }).success
    ).toBe(true);
  });
});
