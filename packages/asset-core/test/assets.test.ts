import { describe, expect, it } from "vitest";
import { resolveProfilePictureAsset } from "../src/assets/index.js";
import { functionalDetailTests } from "./helpers/tags.js";

describe("deterministic immutable asset addresses", functionalDetailTests, () => {
  it("preserves the private Profile picture path using the owning Profile", () => {
    expect(
      resolveProfilePictureAsset({ owner: "user", id: "pic_01ABC" }, "user_01ABC", "pictures")
    ).toEqual({ bucket: "pictures", key: "user_01ABC/pic_01ABC.webp" });
  });

  it("rejects references owned by another producer", () => {
    expect(() =>
      resolveProfilePictureAsset(
        { owner: "other" as unknown as "user", id: "pic_1" },
        "user_1",
        "pictures"
      )
    ).toThrow();
  });

  it.each(["", "../other", "a/b", "a\\b", "%2e%2e", "with space"])(
    "rejects unsafe path component %j",
    (id) => {
      expect(() =>
        resolveProfilePictureAsset({ owner: "user", id }, "user_1", "pictures")
      ).toThrow();
      expect(() =>
        resolveProfilePictureAsset({ owner: "user", id: "pic_1" }, id, "pictures")
      ).toThrow();
    }
  );
});
