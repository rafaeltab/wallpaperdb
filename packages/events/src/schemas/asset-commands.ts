import { z } from "zod";

const utf8 = (maximum: number) =>
  z
    .string()
    .min(1)
    .refine(
      (value) => new TextEncoder().encode(value).length <= maximum,
      `Exceeds ${maximum} UTF-8 bytes`
    );
export const AssetIdentifierSchema = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);
export const OwnerValueSchema = utf8(256);
const correlation = {
  commandId: utf8(128),
  applicationReference: z.string().refine((value) => new TextEncoder().encode(value).length <= 256),
};
export const CreateAssetSchema = z
  .object({ ...correlation, assetType: AssetIdentifierSchema, ownerSubject: OwnerValueSchema })
  .strict();
export const DeleteAssetSchema = z.object({ ...correlation, assetId: utf8(256) }).strict();
/** Asset takes the Owner namespace from the authenticated application, as it does for
 * CreateAsset. Erasure covers the Owner's Assets of every type and from every application in that
 * namespace, so Asset must grant an application this operation explicitly. */
export const EraseOwnerSchema = z
  .object({ ...correlation, ownerSubject: OwnerValueSchema })
  .strict();
export const ERASE_OWNER_TYPE = "asset.command.erase-owner" as const;
export const OWNER_ERASED_TYPE = "asset.owner.erased" as const;
/** Confirms that the Owner is fenced and has no live Assets left, without naming the Owner.
 * Retained bytes are due for reclamation at once, but this does not confirm that they are gone.
 * A repeated command repeats the first count. A refused command gets the ordinary rejected
 * AssetCommandResult with a null assetId. */
export const OwnerErasedSchema = z
  .object({ ...correlation, deletedAssets: z.number().int().nonnegative() })
  .strict();
export const AssetRejectionReasonSchema = z.enum([
  "malformed-command",
  "idempotency-conflict",
  "forbidden-operation",
  "unsupported-type",
  "unavailable-asset",
  "expired-command",
  "owner-erased",
]);
export const AssetCommandResultSchema = z.discriminatedUnion("outcome", [
  z.object({ ...correlation, assetId: utf8(256), outcome: z.literal("created") }).strict(),
  z.object({ ...correlation, assetId: utf8(256), outcome: z.literal("deleted") }).strict(),
  z.object({ ...correlation, assetId: utf8(256), outcome: z.literal("already-deleted") }).strict(),
  z
    .object({
      ...correlation,
      assetId: utf8(256).nullable(),
      outcome: z.literal("rejected"),
      reason: AssetRejectionReasonSchema,
    })
    .strict(),
]);
export type CreateAsset = z.infer<typeof CreateAssetSchema>;
export type DeleteAsset = z.infer<typeof DeleteAssetSchema>;
export type AssetCommandResult = z.infer<typeof AssetCommandResultSchema>;
export type EraseOwner = z.infer<typeof EraseOwnerSchema>;
export type OwnerErased = z.infer<typeof OwnerErasedSchema>;
