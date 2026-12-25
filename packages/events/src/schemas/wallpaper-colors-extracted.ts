import { z } from "zod";
import {
  COLOR_ANCHORS_SHA256,
  COLOR_REFERENCE_COMMIT,
  ColorMeasurementsSchema,
} from "./color-measurements.js";
const measured = {
  provenance: z
    .object({
      referenceCommit: z.literal(COLOR_REFERENCE_COMMIT),
      anchorsSha256: z.literal(COLOR_ANCHORS_SHA256),
      originalSha256: z.string().regex(/^[a-f0-9]{64}$/),
    })
    .strict(),
  measurements: ColorMeasurementsSchema,
};
/** Colors of an Asset's first Default Source. `measurements.version` is the algorithm revision. */
const asset = z
  .object({
    schemaVersion: z.literal(2),
    assetId: z.string().min(1).max(256),
    sourceId: z.string().min(1).max(256),
    /** Counts the Asset's measurements from 1 and only rises. Every replay of a measurement carries
     * the same one. Events published before it existed announce the first one. */
    revision: z.number().int().positive().default(1),
    ...measured,
  })
  .strict();
/** The newest measurement of an Asset as Color Extractor currently holds it, in the shape of the
 * event that announced it. `measuredAt` is when Color Extractor stored it. */
export const AssetColorsSnapshotSchema = asset.extend({
  revision: z.number().int().positive(),
  measuredAt: z.string().datetime(),
});
const eventFields = {
  eventId: z.string().min(1).max(128),
  eventType: z.literal("wallpaper.colors.extracted"),
  timestamp: z.string().datetime(),
};
/** Consumer interpretation of the structurally validated measurement fact. */
export const WallpaperColorsExtractedEventSchema = asset.extend(eventFields).strict();
export const WallpaperColorsExtractedCloudEventSchema = z
  .object({
    specversion: z.literal("1.0"),
    source: z.string().url().max(1024),
    id: z.string().min(1).max(128),
    type: z.literal("wallpaper.colors.extracted"),
    time: z.string().datetime(),
    datacontenttype: z.literal("application/json"),
    correlationid: z.string().max(1024).optional(),
    causationid: z.string().max(1024).optional(),
    causationsource: z.string().max(1024).optional(),
    data: asset,
  })
  .strict();
export type WallpaperColorsExtractedEvent = z.infer<typeof WallpaperColorsExtractedEventSchema>;
export const WALLPAPER_COLORS_EXTRACTED_SUBJECT = "wallpaper.colors.extracted" as const;
