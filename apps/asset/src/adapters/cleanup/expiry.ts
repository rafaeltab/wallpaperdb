import { asc, lte, sql } from 'drizzle-orm';
import type { drizzle } from 'drizzle-orm/node-postgres';
import { assetCommands, erasedOwners } from '../../db/schema.js';

export async function expireCommands(
  db: ReturnType<typeof drizzle>,
  completedBefore: Date,
  limit: number
) {
  const expired = db
    .select({ applicationId: assetCommands.applicationId, commandId: assetCommands.commandId })
    .from(assetCommands)
    .where(lte(assetCommands.completedAt, completedBefore))
    .orderBy(asc(assetCommands.completedAt))
    .limit(limit)
    .for('update', { skipLocked: true });
  const { rowCount } = await db
    .delete(assetCommands)
    .where(sql`(${assetCommands.applicationId}, ${assetCommands.commandId}) IN ${expired}`);
  return rowCount ?? 0;
}

export async function expireOwnerFences(
  db: ReturnType<typeof drizzle>,
  endedBy: Date,
  limit: number
) {
  const ended = db
    .select({ namespace: erasedOwners.ownerNamespace, subject: erasedOwners.ownerSubject })
    .from(erasedOwners)
    .where(lte(erasedOwners.expiresAt, endedBy))
    .orderBy(asc(erasedOwners.expiresAt))
    .limit(limit)
    .for('update', { skipLocked: true });
  const { rowCount } = await db
    .delete(erasedOwners)
    .where(sql`(${erasedOwners.ownerNamespace}, ${erasedOwners.ownerSubject}) IN ${ended}`);
  return rowCount ?? 0;
}
