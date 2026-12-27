import { eq, sql } from 'drizzle-orm';
import { profileErasures } from '../../db/schema.js';
import type { DatabaseClient, DatabaseTransaction } from './types.js';

/** Creating rows about a User that no Profile row guards must hold this lock while checking
 * the fence, or a concurrent erasure could miss them. */
export async function lockProfileIdentity(tx: DatabaseTransaction, profileId: string) {
  await tx.execute(
    sql`SELECT pg_advisory_xact_lock(hashtextextended(${`user.profile:${profileId}`}, 0))`
  );
}

export async function isProfileErased(
  reader: Pick<DatabaseClient, 'select'>,
  profileId: string
): Promise<boolean> {
  const rows = await reader
    .select({ id: profileErasures.profileId })
    .from(profileErasures)
    .where(eq(profileErasures.profileId, profileId));
  return rows.length > 0;
}
