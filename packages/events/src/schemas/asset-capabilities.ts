import { z } from "zod";

const utf8 = (maximum: number) =>
  z
    .string()
    .min(1)
    .refine(
      (value) => new TextEncoder().encode(value).length <= maximum,
      `Exceeds ${maximum} UTF-8 bytes`
    );
const count = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const index = z.number().int().nonnegative();
const depth = z.union([
  z.object({ kind: z.literal("single"), bits: count }).strict(),
  z.object({ kind: z.literal("gain-map"), baseBits: count, mapBits: count }).strict(),
]);
/** One jointly faithful output. Null is an explicit unknown and never satisfies a requirement. */
const capability = z
  .object({
    kind: z.enum(["qualified", "original-only"]),
    format: z.enum(["jpg", "png", "webp", "avif", "gif"]),
    motion: z.enum(["static", "animated"]).nullable(),
    range: z.enum(["sdr", "hdr"]).nullable(),
    gamut: z.enum(["srgb", "p3", "rec2020"]).nullable(),
    depth: depth.nullable(),
    alpha: z.enum(["opaque", "binary", "fractional"]).nullable(),
    coverage: z
      .array(z.object({ nativeIndex: index, limitsIndex: index.nullable() }).strict())
      .min(1),
  })
  .strict();
const snapshot = z
  .object({
    assetId: utf8(256),
    /** Producer-owned and only rising per Asset. At most 18 digits, so it fits a signed 64-bit
     * integer; compare it numerically, never as text. */
    revision: z.string().regex(/^[1-9][0-9]{0,17}$/),
    terminal: z.boolean(),
    nativeCoverage: z.array(z.object({ width: count, height: count }).strict()),
    limits: z.array(
      z
        .object({
          maxWidth: count,
          maxHeight: count,
          maxPixels: count,
          maxAnimationFrames: count,
          maxAnimationPixels: count,
          maxOutputBytes: count,
          fits: z.array(z.enum(["inside", "contain", "cover", "fill"])).min(1),
        })
        .strict()
    ),
    capabilities: z.array(capability),
  })
  .strict();
type Snapshot = z.infer<typeof snapshot>;
type Capability = Snapshot["capabilities"][number];

const complete = ({ motion, range, gamut, depth, alpha }: Capability) =>
  [motion, range, gamut, depth, alpha].every((fact) => fact !== null);

function capabilityProblem(event: Snapshot, row: Capability) {
  if (row.coverage.some(({ nativeIndex }) => nativeIndex >= event.nativeCoverage.length))
    return "Coverage names a missing native size";
  if (row.kind === "original-only")
    return row.coverage.some(({ limitsIndex }) => limitsIndex !== null)
      ? "Original bytes have no output limits"
      : undefined;
  if (!complete(row)) return "A qualified output has no unknown facts";
  return row.coverage.some(
    ({ limitsIndex }) => limitsIndex === null || limitsIndex >= event.limits.length
  )
    ? "A qualified output names its limits"
    : undefined;
}

/** Everything an Asset can deliver at one delivery revision, always complete. An Asset that can
 * deliver nothing yet has empty lists. A terminal snapshot ends the Asset: its lists are empty,
 * its revision is higher than every earlier one, and nothing follows it. */
export const AssetCapabilitiesSchema = snapshot.superRefine((event, context) => {
  if (event.terminal && event.nativeCoverage.length + event.limits.length > 0)
    context.addIssue({ code: "custom", message: "A terminal snapshot covers nothing" });
  if (event.terminal && event.capabilities.length > 0)
    context.addIssue({ code: "custom", message: "A terminal snapshot delivers nothing" });
  for (const [position, row] of event.capabilities.entries()) {
    const message = capabilityProblem(event, row);
    if (message) context.addIssue({ code: "custom", message, path: ["capabilities", position] });
  }
});
export type AssetCapabilities = z.infer<typeof AssetCapabilitiesSchema>;

/** The newest snapshot that Asset announced. `announcedAt` is the time that its
 * `asset.capabilities` event carries. */
export const AnnouncedAssetCapabilitiesSchema = z
  .object({ announcedAt: z.string().datetime(), capabilities: AssetCapabilitiesSchema })
  .strict();
export const ASSET_CAPABILITIES_SUBJECT = "asset.capabilities" as const;
/** The whole message, headers included, never exceeds this. */
export const ASSET_CAPABILITIES_MAX_BYTES = 64 * 1024;
export const AssetCapabilitiesCloudEventSchema = z
  .object({
    specversion: z.literal("1.0"),
    source: z.literal("https://wallpaperdb/asset"),
    id: utf8(128),
    type: z.literal(ASSET_CAPABILITIES_SUBJECT),
    time: z.string().datetime(),
    datacontenttype: z.literal("application/json"),
    correlationid: utf8(256).optional(),
    causationid: utf8(128).optional(),
    causationsource: utf8(256).optional(),
    traceparent: utf8(128).optional(),
    tracestate: utf8(512).optional(),
    data: AssetCapabilitiesSchema,
  })
  .strict();
