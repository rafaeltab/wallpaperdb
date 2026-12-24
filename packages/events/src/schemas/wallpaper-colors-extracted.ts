import { z } from "zod";
import { AssetReferenceSchema } from "./asset-reference.js";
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
/** Colors of an original accepted by Ingestor. */
const upload = z
  .object({
    schemaVersion: z.literal(1),
    wallpaperId: z.string().min(1).max(255),
    original: AssetReferenceSchema.extend({
      owner: z.literal("ingestor"),
      id: z.string().min(1).max(255),
    }),
    ...measured,
  })
  .strict();
/** Colors of an Asset's first Default Source. `measurements.version` is the algorithm revision. */
const asset = z
  .object({
    schemaVersion: z.literal(2),
    assetId: z.string().min(1).max(256),
    sourceId: z.string().min(1).max(256),
    ...measured,
  })
  .strict();
const eventFields = {
  eventId: z.string().min(1).max(128),
  eventType: z.literal("wallpaper.colors.extracted"),
  timestamp: z.string().datetime(),
};
const identityMatches = (
  event: Pick<z.infer<typeof upload>, "wallpaperId" | "original"> | { readonly assetId: string }
) => !("wallpaperId" in event) || event.wallpaperId === event.original.id;
const identityMismatch = "Original identity must match wallpaper";
/** Consumer interpretation of the structurally validated measurement fact. */
export const WallpaperColorsExtractedEventSchema = z
  .discriminatedUnion("schemaVersion", [upload.extend(eventFields), asset.extend(eventFields)])
  .refine(identityMatches, identityMismatch);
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
    data: z
      .discriminatedUnion("schemaVersion", [upload, asset])
      .refine(identityMatches, identityMismatch),
  })
  .strict();
export type WallpaperColorsExtractedEvent = z.infer<typeof WallpaperColorsExtractedEventSchema>;
export const WALLPAPER_COLORS_EXTRACTED_SUBJECT = "wallpaper.colors.extracted" as const;
