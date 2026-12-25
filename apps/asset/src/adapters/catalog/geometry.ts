import { and, eq, sql } from 'drizzle-orm';
import type { drizzle } from 'drizzle-orm/node-postgres';
import { z } from 'zod';
import type { ImageGeometry, InspectionTarget } from '../../capabilities/delivery/index.js';
import { variants, wallpapers } from '../../db/schema.js';

/** Raise this when inspection reports different geometry for the same bytes. Rows with another
 * version are inspected again. */
const version = 1;
const storedGeometry = z
  .object({
    version: z.literal(version),
    width: z.number().int().positive(),
    height: z.number().int().positive(),
    requiresOrientation: z.boolean(),
  })
  .strict()
  .transform(({ version: _version, ...geometry }): ImageGeometry => geometry);

/** Reads geometry this version cannot vouch for as never inspected. */
export function withRememberedGeometry<A extends { readonly inspectedGeometry: unknown }>(
  row: A | undefined
) {
  if (!row) return null;
  return {
    ...row,
    inspectedGeometry: storedGeometry.safeParse(row.inspectedGeometry).data ?? null,
  };
}

/** Writes geometry only to the entry that still names the inspected object. Replicas that
 * inspected it at the same time find the same value and leave the row alone. */
export async function storeGeometry(
  db: ReturnType<typeof drizzle>,
  target: InspectionTarget,
  { width, height, requiresOrientation }: ImageGeometry
) {
  const inspectedGeometry = { version, width, height, requiresOrientation };
  const value = sql`${JSON.stringify(inspectedGeometry)}::jsonb`;
  if (target.source === 'original') {
    await db
      .update(wallpapers)
      .set({ inspectedGeometry })
      .where(
        and(
          eq(wallpapers.id, target.id),
          eq(wallpapers.storageBucket, target.storageBucket),
          eq(wallpapers.storageKey, target.storageKey),
          sql`${wallpapers.inspectedGeometry} is distinct from ${value}`
        )
      );
  } else {
    const parentBucket = db
      .select({ bucket: wallpapers.storageBucket })
      .from(wallpapers)
      .where(eq(wallpapers.id, variants.wallpaperId));
    await db
      .update(variants)
      .set({ inspectedGeometry })
      .where(
        and(
          eq(variants.id, target.id),
          eq(variants.storageKey, target.storageKey),
          // Legacy variants inherit their parent's bucket.
          eq(sql`coalesce(${variants.storageBucket}, (${parentBucket}))`, target.storageBucket),
          sql`${variants.inspectedGeometry} is distinct from ${value}`
        )
      );
  }
}
