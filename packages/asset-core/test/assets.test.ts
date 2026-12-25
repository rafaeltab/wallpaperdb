import { describe, expect, it } from "vitest";
import { resolveOriginalAsset, resolveProfilePictureAsset } from "../src/assets/index.js";
import { functionalDetailTests } from "./helpers/tags.js";

describe("deterministic immutable asset addresses", functionalDetailTests, () => {
  it.each([
    ["image/jpeg", "jpg"],
    ["image/png", "png"],
    ["image/webp", "webp"],
  ])("preserves the stored original path for %s", (mimeType, extension) => {
    expect(
      resolveOriginalAsset({ owner: "ingestor", id: "wlpr_01ABC" }, mimeType, "wallpapers")
    ).toEqual({ bucket: "wallpapers", key: `wlpr_01ABC/original.${extension}` });
  });

  it("preserves the private Profile picture path using the owning Profile", () => {
    expect(
      resolveProfilePictureAsset({ owner: "user", id: "pic_01ABC" }, "user_01ABC", "pictures")
    ).toEqual({ bucket: "pictures", key: "user_01ABC/pic_01ABC.webp" });
  });

  it("rejects references owned by another producer", () => {
    expect(() =>
      resolveOriginalAsset({ owner: "user", id: "pic_1" }, "image/png", "assets")
    ).toThrow();
    expect(() =>
      resolveProfilePictureAsset({ owner: "ingestor", id: "wlpr_1" }, "user_1", "pictures")
    ).toThrow();
  });

  it.each(["", "../other", "a/b", "a\\b", "%2e%2e", "with space"])(
    "rejects unsafe path component %j",
    (id) => {
      expect(() =>
        resolveOriginalAsset({ owner: "ingestor", id }, "image/png", "assets")
      ).toThrow();
      expect(() =>
        resolveProfilePictureAsset({ owner: "user", id }, "user_1", "pictures")
      ).toThrow();
      expect(() =>
        resolveProfilePictureAsset({ owner: "user", id: "pic_1" }, id, "pictures")
      ).toThrow();
    }
  );

  it("rejects unsupported formats instead of guessing an extension", () => {
    expect(() =>
      resolveOriginalAsset({ owner: "ingestor", id: "wlpr_1" }, "image/gif", "assets")
    ).toThrow();
  });
});
