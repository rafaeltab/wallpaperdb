import { z } from "zod";

export interface AssetReference {
  readonly owner: "ingestor" | "variant-generator" | "user";
  readonly id: string;
}
export interface AssetLocation {
  readonly bucket: string;
  readonly key: string;
}
const extensions = { "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp" };
const imageMimeType = z.enum(["image/jpeg", "image/png", "image/webp"]);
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

export function resolveOriginalAsset(
  reference: AssetReference,
  mimeType: string,
  bucket: string
): AssetLocation {
  const id = ownedId(reference, "ingestor");
  return {
    bucket: bucketName.parse(bucket),
    key: `${id}/original.${extensions[imageMimeType.parse(mimeType)]}`,
  };
}

export function resolveVariantAsset(
  reference: AssetReference,
  metadata: { readonly wallpaperId: string; readonly mimeType: string },
  bucket: string
): AssetLocation {
  assertOwner(reference, "variant-generator");
  const wallpaperId = pathComponent.parse(metadata.wallpaperId);
  const mimeType = imageMimeType.parse(metadata.mimeType);
  const [width, height] = variantDimensions(reference.id, wallpaperId, mimeType);
  return {
    bucket: bucketName.parse(bucket),
    key: `${wallpaperId}/variant_${width}x${height}.${extensions[mimeType]}`,
  };
}

function variantDimensions(id: string, wallpaperId: string, mimeType: string): [string, string] {
  const match = /^([A-Za-z0-9_-]+):([1-9][0-9]*)x([1-9][0-9]*):(image\/(?:jpeg|png|webp))$/.exec(
    id
  );
  if (match && match[1] === wallpaperId && match[4] === mimeType) {
    const [, , width, height] = match;
    if ([width, height].every((dimension) => Number.isSafeInteger(Number(dimension))))
      return [width, height];
  }
  throw new Error("Variant identity does not match its wallpaper, target or format");
}

export function resolveProfilePictureAsset(
  reference: AssetReference,
  profileId: string,
  bucket: string
): AssetLocation {
  const id = ownedId(reference, "user");
  return { bucket: bucketName.parse(bucket), key: `${pathComponent.parse(profileId)}/${id}.webp` };
}
