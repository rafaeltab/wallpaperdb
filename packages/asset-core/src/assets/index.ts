import { z } from "zod";

export interface AssetReference {
  readonly owner: "user";
  readonly id: string;
}
export interface AssetLocation {
  readonly bucket: string;
  readonly key: string;
}
const pathComponent = z
  .string()
  .min(1)
  .max(255)
  .regex(/^[A-Za-z0-9_-]+$/);
const bucketName = z.string().min(1).max(255);
function assertOwner(reference: AssetReference, owner: AssetReference["owner"]): void {
  if (reference.owner !== owner)
    throw new Error("Asset reference owner does not match its purpose");
}
function ownedId(reference: AssetReference, owner: AssetReference["owner"]): string {
  assertOwner(reference, owner);
  return pathComponent.parse(reference.id);
}

export function resolveProfilePictureAsset(
  reference: AssetReference,
  profileId: string,
  bucket: string
): AssetLocation {
  const id = ownedId(reference, "user");
  return { bucket: bucketName.parse(bucket), key: `${pathComponent.parse(profileId)}/${id}.webp` };
}
