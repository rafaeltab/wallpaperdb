import { expect, it } from "vitest";
import {
  AnnouncedAssetCapabilitiesSchema,
  AssetCapabilitiesCloudEventSchema,
} from "../src/schemas/index.js";
import { contractDetailTests } from "./helpers/tags.js";

const png = {
  kind: "qualified",
  format: "png",
  motion: "static",
  range: "sdr",
  gamut: "srgb",
  depth: { kind: "single", bits: 8 },
  alpha: "opaque",
  coverage: [{ nativeIndex: 0, limitsIndex: 0 }],
};
const unknownOriginal = {
  kind: "original-only",
  format: "avif",
  motion: null,
  range: null,
  gamut: null,
  depth: { kind: "gain-map", baseBits: 8, mapBits: 10 },
  alpha: null,
  coverage: [{ nativeIndex: 0, limitsIndex: null }],
};
const live = {
  assetId: "asset_1",
  revision: "12",
  terminal: false,
  nativeCoverage: [{ width: 1920, height: 1080 }],
  limits: [
    {
      maxWidth: 7680,
      maxHeight: 7680,
      maxPixels: 33177600,
      maxAnimationFrames: 10000,
      maxAnimationPixels: 50000000,
      maxOutputBytes: 67108864,
      fits: ["inside", "contain", "cover", "fill"],
    },
  ],
  capabilities: [unknownOriginal, png],
};
const empty = { nativeCoverage: [], limits: [], capabilities: [] };
const event = (data: Record<string, unknown>) => ({
  specversion: "1.0",
  source: "https://wallpaperdb/asset",
  id: "capabilities_1",
  type: "asset.capabilities",
  time: "2026-12-25T10:00:00.000Z",
  datacontenttype: "application/json",
  data,
});
const accepted = (data: Record<string, unknown>) =>
  AssetCapabilitiesCloudEventSchema.safeParse(event(data)).success;

it.each([
  ["qualified outputs beside an original with unknown facts", live],
  ["an Asset that can deliver nothing yet", { ...live, ...empty }],
  ["the end of an Asset", { ...live, ...empty, terminal: true }],
])("describes %s", contractDetailTests, (_name, data) => {
  expect(AssetCapabilitiesCloudEventSchema.parse(event(data))).toEqual(event(data));
});

it.each([
  ["native coverage", { nativeCoverage: live.nativeCoverage }],
  ["limits", { limits: live.limits }],
  ["capabilities", { ...live }],
])("rejects a terminal snapshot that still carries %s", contractDetailTests, (_name, part) => {
  expect(accepted({ ...live, ...empty, ...part, terminal: true })).toBe(false);
});

it.each([
  ["a missing native size", { ...png, coverage: [{ nativeIndex: 1, limitsIndex: 0 }] }],
  ["missing limits", { ...png, coverage: [{ nativeIndex: 0, limitsIndex: 1 }] }],
  ["no limits for a conversion", { ...png, coverage: [{ nativeIndex: 0, limitsIndex: null }] }],
  [
    "limits for original bytes",
    { ...unknownOriginal, coverage: [{ nativeIndex: 0, limitsIndex: 0 }] },
  ],
  ["no size at all", { ...png, coverage: [] }],
  ["an unknown fact in a conversion", { ...png, gamut: null }],
])("rejects a capability with %s", contractDetailTests, (_name, row) => {
  expect(accepted({ ...live, capabilities: [row] })).toBe(false);
});

it.each(["0", "01", "-1", "1.5", "", "1000000000000000000"])(
  "rejects %j as a delivery revision",
  contractDetailTests,
  (revision) => {
    expect(accepted({ ...live, revision })).toBe(false);
  }
);

it("keeps the largest revision within a signed 64-bit integer", contractDetailTests, () => {
  expect(accepted({ ...live, revision: "999999999999999999" })).toBe(true);
});

it.each([
  "ownerSubject",
  "ownerNamespace",
  "applicationId",
  "sourceId",
  "defaultSourceId",
  "sources",
  "storageKey",
  "materialized",
  "diagnostics",
])("rejects a snapshot naming %s", contractDetailTests, (field) => {
  expect(accepted({ ...live, [field]: "private" })).toBe(false);
  expect(accepted({ ...live, capabilities: [{ ...png, [field]: "private" }] })).toBe(false);
});

it("requires the time and a valid snapshot of the newest announcement", contractDetailTests, () => {
  const announced = { announcedAt: "2026-12-25T10:00:00.000Z", capabilities: live };
  expect(AnnouncedAssetCapabilitiesSchema.parse(announced)).toEqual(announced);
  for (const change of [
    { announcedAt: undefined },
    { announcedAt: "yesterday" },
    { capabilities: { ...live, revision: "0" } },
    { ownerSubject: "private" },
  ])
    expect(AnnouncedAssetCapabilitiesSchema.safeParse({ ...announced, ...change }).success).toBe(
      false
    );
});
