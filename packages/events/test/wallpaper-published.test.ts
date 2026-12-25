import { expect, it } from "vitest";
import { WallpaperPublishedSchema, WallpaperSnapshotSchema } from "../src/schemas/index.js";
import { contractDetailTests } from "./helpers/tags.js";

it(
  "identifies the committed Wallpaper Asset and stable analysis provenance without storage ownership",
  contractDetailTests,
  () => {
    const data = {
      wallpaperId: "wallpaper-1",
      contributorId: "creator-1",
      assetId: "asset-1",
      firstSourceId: "source-1",
      initialAnalysisSourceId: "source-1",
      version: 1,
    };
    expect(WallpaperPublishedSchema.parse(data)).toEqual(data);
    expect(
      WallpaperPublishedSchema.safeParse({ ...data, storageKey: "private/path" }).success
    ).toBe(false);
    expect(WallpaperPublishedSchema.safeParse({ ...data, renditions: [] }).success).toBe(false);
  }
);

it("reads a publication from before versions as the first version", contractDetailTests, () => {
  const data = {
    wallpaperId: "wallpaper-1",
    contributorId: "creator-1",
    assetId: "asset-1",
    firstSourceId: "source-1",
    initialAnalysisSourceId: "source-1",
  };
  expect(WallpaperPublishedSchema.parse(data)).toEqual({ ...data, version: 1 });
  expect(WallpaperPublishedSchema.safeParse({ ...data, version: 0 }).success).toBe(false);
});

it("requires the version and the publication time of a snapshot", contractDetailTests, () => {
  const snapshot = {
    wallpaperId: "wallpaper-1",
    contributorId: "creator-1",
    assetId: "asset-1",
    firstSourceId: "source-1",
    initialAnalysisSourceId: "source-1",
    version: 1,
    publishedAt: "2026-12-25T00:00:00.000Z",
  };
  expect(WallpaperSnapshotSchema.parse(snapshot)).toEqual(snapshot);
  for (const change of [
    { version: undefined },
    { publishedAt: undefined },
    { publishedAt: "yesterday" },
    { requestKey: "private" },
  ])
    expect(WallpaperSnapshotSchema.safeParse({ ...snapshot, ...change }).success).toBe(false);
});
