import { expect, it } from "vitest";
import {
  AssetAnalysisInputAcceptedCloudEventSchema,
  AssetColorsSnapshotSchema,
  WallpaperColorsExtractedCloudEventSchema,
} from "../src/schemas/index.js";
import {
  COLOR_ANCHORS_SHA256,
  COLOR_CUTOFFS,
  COLOR_FEATURE_NAMES,
  COLOR_REFERENCE_COMMIT,
} from "../src/color-vocabulary.js";
import { contractDetailTests } from "./helpers/tags.js";

const accepted = {
  specversion: "1.0",
  source: "https://wallpaperdb/asset",
  id: "analysis_1",
  type: "asset.analysis-input.accepted",
  time: "2026-12-24T10:00:00.000Z",
  datacontenttype: "application/json",
  causationid: "request-1",
  causationsource: "https://wallpaperdb/asset/authors",
  data: {
    assetId: "asset_1",
    sourceId: "source_1",
    purpose: "wallpaper-colors",
    analysisInputId: "analysis_1",
  },
};
const zeros = Array.from({ length: 256 }, () => 0);
const measurements = {
  version: "shade-hue-256-v1",
  sampleCount: 16384,
  layers: COLOR_CUTOFFS.map((cutoff) => ({ cutoff, coverage: zeros, quality: zeros })),
  named: Object.fromEntries(COLOR_FEATURE_NAMES.map((name) => [name, { coverage: 0, quality: 0 }])),
};
const colors = (data: Record<string, unknown>) => ({
  specversion: "1.0",
  source: "https://wallpaperdb/color-extractor",
  id: "colors-1",
  type: "wallpaper.colors.extracted",
  time: "2026-12-24T10:00:00.000Z",
  datacontenttype: "application/json",
  data: {
    provenance: {
      referenceCommit: COLOR_REFERENCE_COMMIT,
      anchorsSha256: COLOR_ANCHORS_SHA256,
      originalSha256: "a".repeat(64),
    },
    measurements,
    ...data,
  },
});
const asset = { schemaVersion: 2, assetId: "asset_1", sourceId: "source_1", revision: 3 };

it("binds one analysis purpose to the exact first Default Source", contractDetailTests, () => {
  expect(AssetAnalysisInputAcceptedCloudEventSchema.parse(accepted)).toEqual(accepted);
});

it.each([
  ["another purpose", { purpose: "restoration" }],
  ["an Owner", { ownerSubject: "user_1" }],
  ["storage coordinates", { storageKey: "private/path" }],
  ["a missing Source", { sourceId: undefined }],
])("rejects an analysis input naming %s", contractDetailTests, (_name, change) => {
  expect(
    AssetAnalysisInputAcceptedCloudEventSchema.safeParse({
      ...accepted,
      data: { ...accepted.data, ...change },
    }).success
  ).toBe(false);
});

it("accepts colors measured from an Asset's exact Source", contractDetailTests, () => {
  const event = colors(asset);
  expect(WallpaperColorsExtractedCloudEventSchema.parse(event)).toEqual(event);
});

it.each([
  ["no Source", { ...asset, sourceId: undefined }],
  ["an Owner", { ...asset, ownerSubject: "user_1" }],
  ["storage coordinates", { ...asset, storageKey: "private/path" }],
  [
    "a retired schemaVersion 1 payload",
    {
      schemaVersion: 1,
      wallpaperId: "wallpaper_1",
      original: { owner: "legacy", id: "wallpaper_1" },
    },
  ],
  ["a revision before the first", { ...asset, revision: 0 }],
  ["a fractional revision", { ...asset, revision: 1.5 }],
])("rejects Asset colors carrying %s", contractDetailTests, (_name, subject) => {
  expect(WallpaperColorsExtractedCloudEventSchema.safeParse(colors(subject)).success).toBe(false);
});

it("reads Asset colors from before revisions as the first revision", contractDetailTests, () => {
  const { revision: _missing, ...earlier } = asset;
  expect(WallpaperColorsExtractedCloudEventSchema.parse(colors(earlier)).data).toMatchObject({
    assetId: "asset_1",
    revision: 1,
  });
});

it("reads an Asset's current colors with their time", contractDetailTests, () => {
  const snapshot = { ...colors(asset).data, measuredAt: "2026-12-24T10:00:01.000Z" };
  expect(AssetColorsSnapshotSchema.parse(snapshot)).toEqual(snapshot);
});

it.each([
  ["no revision", { revision: undefined }],
  ["no time", { measuredAt: undefined }],
  [
    "a retired schemaVersion 1 payload",
    {
      schemaVersion: 1,
      wallpaperId: "wallpaper_1",
      original: { owner: "legacy", id: "wallpaper_1" },
      assetId: undefined,
      sourceId: undefined,
    },
  ],
])("rejects current colors with %s", contractDetailTests, (_name, change) => {
  const snapshot = { ...colors(asset).data, measuredAt: "2026-12-24T10:00:01.000Z", ...change };
  expect(AssetColorsSnapshotSchema.safeParse(snapshot).success).toBe(false);
});
