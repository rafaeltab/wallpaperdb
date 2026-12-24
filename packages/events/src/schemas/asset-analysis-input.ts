import { z } from "zod";

const identity = z.string().min(1).max(256);
/** The immutable Source an Asset accepted first, offered to one analysis purpose. Later Default,
 * replacement and withdrawal changes never produce another. It names no Owner or storage. */
export const AssetAnalysisInputAcceptedSchema = z
  .object({
    assetId: identity,
    sourceId: identity,
    purpose: z.literal("wallpaper-colors"),
    analysisInputId: identity,
  })
  .strict();
export type AssetAnalysisInputAccepted = z.infer<typeof AssetAnalysisInputAcceptedSchema>;
export const ASSET_ANALYSIS_INPUT_ACCEPTED_SUBJECT = "asset.analysis-input.accepted" as const;
export const AssetAnalysisInputAcceptedCloudEventSchema = z
  .object({
    specversion: z.literal("1.0"),
    source: z.string().url().max(1024),
    id: identity,
    type: z.literal(ASSET_ANALYSIS_INPUT_ACCEPTED_SUBJECT),
    time: z.string().datetime(),
    datacontenttype: z.literal("application/json"),
    correlationid: z.string().min(1).max(1024).optional(),
    causationid: z.string().min(1).max(1024).optional(),
    causationsource: z.string().min(1).max(1024).optional(),
    traceparent: z.string().max(512).optional(),
    tracestate: z.string().max(512).optional(),
    data: AssetAnalysisInputAcceptedSchema,
  })
  .strict();
