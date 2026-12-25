import { and, eq, sql } from 'drizzle-orm';
import type { drizzle } from 'drizzle-orm/node-postgres';
import type { ImageGeometry, InspectionTarget } from '../../capabilities/delivery/index.js';
import { variants, wallpapers } from '../../db/schema.js';

/** Writes geometry only to the entry that still names the inspected object. */
export async function storeGeometry(
  db: ReturnType<typeof drizzle>,
  target: InspectionTarget,
  inspectedGeometry: ImageGeometry
) {
  if (target.source === 'original') {
    await db
      .update(wallpapers)
      .set({ inspectedGeometry })
      .where(
        and(
          eq(wallpapers.id, target.id),
          eq(wallpapers.storageBucket, target.storageBucket),
          eq(wallpapers.storageKey, target.storageKey)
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
          eq(sql`coalesce(${variants.storageBucket}, (${parentBucket}))`, target.storageBucket)
        )
      );
  }
}
